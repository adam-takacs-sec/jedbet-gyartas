#!/usr/bin/env python3
"""JEDBET Pi-ügynök.

Két dolgot csinál, mást semmit:
  1. Percenként (SAMPLE_SEC) leolvassa a DS18B20 szenzorokat, és felküldi a mérést a
     gyártási oldalnak. Ha nincs net, a mérés egy helyi SQLite-pufferben vár,
     és visszatöltődik, amint újra van kapcsolat.
  2. Pár másodpercenként megnézi, van-e nyomtatandó címke, és ha van,
     kinyomtatja a niimbot_b1.py-jal.
  3. 10 másodpercenként jelenti a dugaljak (fűtő, ventilátor) állapotát, és
     beállítja az oldalon kért állapotot. Bekapcsoláskor a Shelly 2 perces visszaszámlálót
     kap, amit minden kör megújít: ha a Pi leáll, a fűtő magától lekapcsol.
  4. Helyi tartalékvezérlés: ha az automatika fut, a szerver minden válaszban elküldi a
     beállításait (local). Az ügynök ezt elmenti (jedbet-box.json), és ha a szerver 30 mp-ig
     nem elérhető (nincs net, Cloudflare-hiba, kimerült D1-keret), ugyanazzal a logikával
     maga vezérli tovább a dobozt a helyi mérésekből, amíg a szerver vissza nem tér.

Csak kifelé kapcsolódik (HTTPS), nem nyit portot. Csak a Python standard
könyvtárát használja.

Beállítás: /home/admin/jedbet-agent.env
  API_URL=https://jedbet.xyz
  DEVICE_TOKEN=...
  PRINTER_PORT=/dev/rfcomm0        (opcionális; USB-n /dev/ttyACM0)
  NIIMCTL=/home/admin/niimbot_b1.py   (opcionális)
  SHELLY_HEATER=192.168.1.201       (opcionális; üresen hagyva nincs fűtésvezérlés)
  SHELLY_FAN=192.168.1.202          (opcionális; üresen hagyva nincs ventilátorvezérlés)
  SAMPLE_SEC=60                     (opcionális; mérési időköz másodpercben, a fűtésszabályozáshoz kell a sűrű mérés)
"""
import base64
import glob
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone

HOME = os.path.dirname(os.path.abspath(__file__))
ENV_FILE = os.environ.get("JEDBET_ENV", os.path.join(HOME, "jedbet-agent.env"))
BUFFER_DB = os.path.join(HOME, "jedbet-buffer.sqlite")
LOCAL_FILE = os.path.join(HOME, "jedbet-box.json")
SAMPLE_SEC = 60
PRINT_POLL_SEC = 4
PLUG_POLL_SEC = 10
PLUG_SAFETY_SEC = 120   # ennyi idő után kapcsol le a dugalj, ha nem jön megújítás
LOCAL_AFTER_SEC = 30    # ennyi szerverkiesés után vált helyi vezérlésre
LOCAL_MAX_H = 36        # ennél tovább helyben nem fűtünk (a kötés közben elkészülhetett)
STALE_SEC = 180         # ennél régebbi helyi mérés = nincs adat → fűtő KI
EMERGENCY_C = 5
W1_GLOB = os.environ.get("JEDBET_W1_GLOB", "/sys/bus/w1/devices/28-*")


def log(*a):
    print(datetime.now().strftime("%H:%M:%S"), *a, flush=True)


def load_env():
    cfg = {}
    try:
        with open(ENV_FILE) as f:
            for line in f:
                line = line.strip()
                if line and not line.startswith("#") and "=" in line:
                    k, v = line.split("=", 1)
                    cfg[k.strip()] = v.strip()
    except FileNotFoundError:
        sys.exit(f"Hiányzik a beállítófájl: {ENV_FILE}")
    for k in ("API_URL", "DEVICE_TOKEN"):
        if not cfg.get(k):
            sys.exit(f"Hiányzik a(z) {k} a {ENV_FILE} fájlból")
    cfg["API_URL"] = cfg["API_URL"].rstrip("/")
    cfg.setdefault("PRINTER_PORT", "/dev/rfcomm0")
    cfg.setdefault("NIIMCTL", os.path.join(HOME, "niimbot_b1.py"))
    cfg.setdefault("SHELLY_HEATER", "192.168.1.201")
    cfg.setdefault("SHELLY_FAN", "192.168.1.202")
    cfg.setdefault("SAMPLE_SEC", os.environ.get("JEDBET_SAMPLE_SEC", str(SAMPLE_SEC)))
    return cfg


CFG = load_env()
SAMPLE_SEC = max(15, int(CFG["SAMPLE_SEC"]))


def request(method, path, payload=None, timeout=15):
    data = json.dumps(payload).encode() if payload is not None else None
    req = urllib.request.Request(
        CFG["API_URL"] + path, data=data, method=method,
        headers={"Authorization": "Bearer " + CFG["DEVICE_TOKEN"],
                 "Content-Type": "application/json",
                 "User-Agent": "jedbet-pi-agent/1"})
    with urllib.request.urlopen(req, timeout=timeout) as res:
        body = res.read()
        return res.status, (json.loads(body) if body else None)


# --------------------------------------------------------------------------
# Szenzorok
# --------------------------------------------------------------------------
def read_sensor(path):
    """Egy DS18B20 leolvasása; CRC-hiba vagy 85 °C-os (bekapcsolási) érték esetén None."""
    for _ in range(3):
        try:
            with open(os.path.join(path, "w1_slave")) as f:
                lines = f.read().splitlines()
            if len(lines) >= 2 and lines[0].strip().endswith("YES") and "t=" in lines[1]:
                t = int(lines[1].split("t=")[1]) / 1000.0
                if t != 85.0 and -55 < t < 125:
                    return t
        except OSError:
            pass
        time.sleep(1)
    return None


def buffer_conn():
    con = sqlite3.connect(BUFFER_DB, timeout=10)
    con.execute("CREATE TABLE IF NOT EXISTS pending (sensor_id TEXT, ts TEXT, temp REAL, PRIMARY KEY (sensor_id, ts))")
    return con


def system_status():
    st = {"sensors_on_bus": len(glob.glob(W1_GLOB))}
    try:
        with open("/sys/class/thermal/thermal_zone0/temp") as f:
            st["cpu_c"] = round(int(f.read()) / 1000, 1)
        with open("/proc/uptime") as f:
            st["uptime_h"] = round(float(f.read().split()[0]) / 3600, 1)
    except OSError:
        pass
    return st


LATEST = {}  # szenzor → (hőmérséklet, unix idő): a helyi tartalékvezérléshez


def sensor_loop():
    con = buffer_conn()
    while True:
        started = time.time()
        ts = datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")
        rows = []
        paths = sorted(glob.glob(W1_GLOB))
        if not paths:
            log("NINCS szenzor az 1-Wire buszon (kábel / felhúzó ellenállás / GND?)")
        for path in paths:
            t = read_sensor(path)
            sid = os.path.basename(path)
            if t is None:
                log("szenzor hiba:", sid)
                continue
            rows.append((sid, ts, t))
            LATEST[sid] = (t, time.time())
        if rows:
            con.executemany("INSERT OR IGNORE INTO pending VALUES (?,?,?)", rows)
            con.commit()
        flush(con)
        time.sleep(max(5, SAMPLE_SEC - (time.time() - started)))


FLUSH_RETRY = {"next": 0.0, "wait": 60.0}  # sikertelen felküldés után egyre ritkábban próbálunk


def flush(con):
    """A puffer felküldése, legrégebbivel kezdve, legfeljebb 500-asával.

    Hiba után 1, 2, 4 … legfeljebb 30 percet vár a következő próbáig: ha a szerver
    oldalon a tranzakció visszagörgetődik (pl. kimerült D1-keret), a percenként
    újraküldött, egyre nagyobb puffer különben a napi írási keretet is elvinné.
    """
    if time.time() < FLUSH_RETRY["next"]:
        return
    while True:
        batch = con.execute("SELECT sensor_id, ts, temp FROM pending ORDER BY ts LIMIT 500").fetchall()
        payload = {"readings": [{"sensor_id": s, "ts": t, "temp": v} for s, t, v in batch],
                   "status": system_status()}
        try:
            request("POST", "/device/readings", payload)
        except (urllib.error.URLError, OSError, ValueError) as e:
            n = con.execute("SELECT COUNT(*) FROM pending").fetchone()[0]
            FLUSH_RETRY["next"] = time.time() + FLUSH_RETRY["wait"]
            log(f"felküldés sikertelen ({e}); pufferben: {n}; újra {int(FLUSH_RETRY['wait'] // 60)} perc múlva")
            FLUSH_RETRY["wait"] = min(FLUSH_RETRY["wait"] * 2, 1800)
            return
        FLUSH_RETRY["wait"] = 60.0
        if batch:
            con.executemany("DELETE FROM pending WHERE sensor_id = ? AND ts = ?", [(s, t) for s, t, _ in batch])
            con.commit()
        if len(batch) < 500:
            return


# --------------------------------------------------------------------------
# Nyomtatás
# --------------------------------------------------------------------------
def print_loop():
    while True:
        try:
            status, job = request("GET", "/device/print-jobs/next", timeout=20)
            if status == 200 and job:
                handle_print(job)
                continue
        except (urllib.error.URLError, OSError, ValueError) as e:
            log("nyomtatási sor nem elérhető:", e)
            time.sleep(30)
        time.sleep(PRINT_POLL_SEC)


def handle_print(job):
    ok, err = False, ""
    fd, path = tempfile.mkstemp(suffix=".png")
    try:
        if job.get("spec"):
            # A címkét itt rajzoljuk ki, a nyomtató felbontásán, élsimítás nélkül.
            import label_render
            os.close(fd)
            label_render.render(job["spec"]).save(path)
        else:
            with os.fdopen(fd, "wb") as f:
                f.write(base64.b64decode(job["png_base64"]))
        res = subprocess.run(["python3", CFG["NIIMCTL"], "-p", CFG["PRINTER_PORT"], "-i", path],
                             cwd=os.path.dirname(CFG["NIIMCTL"]), capture_output=True, text=True, timeout=90)
        ok = res.returncode == 0
        err = "" if ok else (res.stderr or res.stdout)[-400:]
    except Exception as e:  # noqa: BLE001 – a hibát visszaküldjük az oldalnak
        err = str(e)[-400:]
    finally:
        try:
            os.remove(path)
        except OSError:
            pass
    log(f"címke #{job['id']}:", "kész" if ok else "HIBA " + err)
    try:
        request("POST", f"/device/print-jobs/{job['id']}", {"ok": ok, "error": err})
    except (urllib.error.URLError, OSError) as e:
        log("visszajelzés sikertelen:", e)


# --------------------------------------------------------------------------
# Okos dugaljak (Shelly Plug, helyi hálózaton): fűtő és ventilátor
# --------------------------------------------------------------------------
PLUGS = {"futo": CFG["SHELLY_HEATER"], "venti": CFG["SHELLY_FAN"]}
PLUGS = {k: v for k, v in PLUGS.items() if v}


def shelly(host, method, **params):
    q = urllib.parse.urlencode({k: (str(v).lower() if isinstance(v, bool) else v) for k, v in params.items()})
    with urllib.request.urlopen(f"http://{host}/rpc/{method}?{q}", timeout=5) as res:
        return json.loads(res.read() or b"null")


def plug_status(host):
    try:
        st = shelly(host, "Switch.GetStatus", id=0)
        return {"on": bool(st.get("output")), "apower": st.get("apower"), "error": ",".join(st.get("errors") or [])}
    except (urllib.error.URLError, OSError, ValueError) as e:
        return {"on": None, "apower": None, "error": f"Shelly nem elérhető: {e}"}


# --------------------------------------------------------------------------
# Helyi tartalékvezérlés (ugyanaz, mint a szerveren: src/box.js phaseAt + decide, hűtés nélkül)
# --------------------------------------------------------------------------
def iso_ms(s):
    return datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp()


def load_local():
    try:
        with open(LOCAL_FILE) as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def save_local(cfg):
    try:
        tmp = LOCAL_FILE + ".tmp"
        with open(tmp, "w") as f:
            json.dump(cfg, f)
        os.replace(tmp, LOCAL_FILE)
    except OSError as e:
        log("helyi beállítás mentése sikertelen:", e)


def local_target(cfg, now):
    """A fázis és a cél, mint a szerveren (phaseAt). Hűtést helyben nem csinálunk."""
    s = cfg["settings"]
    if cfg.get("cool_started_at"):
        return "hutes", None
    h = (now - iso_ms(cfg["started_at"])) / 3600
    if h < s["delay_h"]:
        return "varakozas", s["min_c"]
    rs = cfg.get("ramp_started_at")
    rh = max(0.0, (now - iso_ms(rs)) / 3600) if rs else 0.0
    base = cfg.get("ramp_base")
    ramp = max(s["min_c"], (s["min_c"] if base is None else base) + s["ramp_c_per_h"] * rh)
    if ramp < s["hold_c"]:
        return "felfutes", round(ramp, 1)
    return "tartas", s["hold_c"]


def local_decide(cfg, heater_was_on, now):
    """→ (fűtő, ventilátor, ok). A doboz levegő-szenzorainak friss helyi méréseiből."""
    s = cfg["settings"]
    if (now - cfg.get("saved_at", now)) / 3600 > LOCAL_MAX_H:
        return False, False, f"{LOCAL_MAX_H} óránál régebbi beállítás, helyben nem fűtök"
    phase, target = local_target(cfg, now)
    if target is None:
        return False, False, "hűtés/kész fázis: helyben minden KI"
    temps = []
    for sid, off in cfg.get("sensors", {}).items():
        v = LATEST.get(sid)
        if v and now - v[1] <= STALE_SEC:
            temps.append(v[0] + (off or 0))
    if not temps:
        return False, False, "nincs friss mérés, fűtő KI"
    cold, hot = min(temps), max(temps)
    if hot >= s["max_air_c"] + EMERGENCY_C:
        return False, True, f"túlmelegedés {hot:.1f} °C, szellőztet"
    if hot >= s["max_air_c"] or (not heater_was_on and hot > s["max_air_c"] - 1):
        return False, False, f"legmelegebb pont {hot:.1f} °C, szünet"
    heater = heater_was_on
    if cold <= target - s["hyst_c"]:
        heater = True
    elif cold >= target + 0.5:
        heater = False
    return heater, False, f"{phase}: min {cold:.1f} max {hot:.1f} cél {target:.1f}"


def apply_plugs(want, actual):
    for pid, host in PLUGS.items():
        on = bool(want.get(pid))
        try:
            if on:
                shelly(host, "Switch.Set", id=0, on=True, toggle_after=PLUG_SAFETY_SEC)
            elif actual[pid].get("on"):
                shelly(host, "Switch.Set", id=0, on=False)
            if on != actual[pid].get("on"):
                log(f"{pid}:", "BE" if on else "KI")
        except (urllib.error.URLError, OSError, ValueError) as e:
            log(f"{pid}: Shelly hiba:", e)


def plugs_loop():
    last_err = None
    last_ok = time.time()
    local_cfg = load_local()
    local_mode = False
    heater_local = False
    last_reason = None
    while True:
        actual = {pid: plug_status(host) for pid, host in PLUGS.items()}
        try:
            status, want = request("POST", "/device/plugs", actual, timeout=10)
            if status != 200 or not isinstance(want, dict):
                raise ValueError(f"váratlan válasz: {status}")
            last_err = None
            last_ok = time.time()
            # A szerver él: a mérések felküldése ne várjon tovább (a szerveroldali vezérlés
            # friss mérések nélkül lekapcsolná a fűtőt).
            if FLUSH_RETRY["next"] > time.time():
                FLUSH_RETRY["next"] = 0.0
            if local_mode:
                log("szerver újra elérhető, helyi vezérlés VÉGE")
                local_mode = False
            loc = want.get("local")
            if isinstance(loc, dict):
                if loc.get("active") and loc.get("settings") and loc.get("started_at"):
                    loc["saved_at"] = time.time()
                    local_cfg = loc
                    save_local(loc)
                elif not loc.get("active") and local_cfg:
                    local_cfg = None  # az automatika le van állítva: helyben sem vezérlünk
                    try:
                        os.remove(LOCAL_FILE)
                    except OSError:
                        pass
            heater_local = bool(want.get("futo"))
            apply_plugs(want, actual)
        except Exception as e:  # noqa: BLE001 – a szál semmilyen hibától ne álljon le
            if not isinstance(e, (urllib.error.URLError, OSError, ValueError)):
                log("dugaljak: váratlan hiba:", repr(e))
            if str(e) != last_err:
                log("dugaljak: szerver nem elérhető:", e)
            last_err = str(e)
            down = time.time() - last_ok
            if local_cfg and down >= LOCAL_AFTER_SEC:
                if not local_mode:
                    log(f"HELYI VEZÉRLÉS indul ({int(down)} mp szerverkiesés után)")
                    local_mode = True
                    heater_local = bool(actual.get("futo", {}).get("on"))
                try:
                    heater_local, fan, reason = local_decide(local_cfg, heater_local, time.time())
                except Exception as e2:  # noqa: BLE001 – hibás mentett beállítás: biztonságosan minden KI
                    heater_local, fan, reason = False, False, f"helyi vezérlési hiba ({e2!r}), minden KI"
                apply_plugs({"futo": heater_local, "venti": fan}, actual)
                if reason != last_reason:
                    log("helyi:", reason, "→ fűtő", "BE" if heater_local else "KI")
                    last_reason = reason
            # Helyi beállítás nélkül nem újítjuk a visszaszámlálót: a dugaljak
            # PLUG_SAFETY_SEC múlva maguktól lekapcsolnak.
        time.sleep(PLUG_POLL_SEC)


if __name__ == "__main__":
    log("JEDBET ügynök indul →", CFG["API_URL"])
    threading.Thread(target=print_loop, daemon=True).start()
    if PLUGS:
        threading.Thread(target=plugs_loop, daemon=True).start()
    sensor_loop()
