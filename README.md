# JEDBET gyártási rendszer (jedbet.xyz)

Cloudflare Worker + D1. A böngészős felület Cloudflare Access mögött van; a Raspberry Pi
csak kifelé kapcsolódik, tokennel.

```
böngésző ──(Access)──> jedbet.xyz  Worker ── D1 (jedbet-gyartas-db)
                                     ▲
Pi (jedbet_agent.py) ── HTTPS ───────┘  /device/readings, /device/print-jobs
```

## Mit hol csinál

| | |
|---|---|
| `src/worker.js` | API: keverés, öntés, készlet, munkák, szenzoradat, nyomtatási sor, érlelés |
| `src/napi.js` | Napi lap: tervezett és plusz feladatok, öntés indítása/lezárása (→ kötés), napzárás, munkások, munkanapló, kifizetések |
| `src/maturity.js` | Nurse–Saul (T₀ = −10 °C) és egyenértékű kor (Freiesleben Hansen, 20 °C) |
| `public/` | A felület. A címkét a böngésző rajzolja (384×240, 1 bites PNG, QR-ral) |
| `src/box.js` | Kötődoboz automatika: fázisok és termosztát (tiszta függvények) |
| `pi/jedbet_agent.py` | Percenként szenzorok → felhő (helyi pufferrel); nyomtatási sor → `niimctl.py`; dugaljak (Shelly) |
| `pi/install.sh` | A Pi-n: telepíti az ügynököt, leállítja a régi szolgáltatásokat, tokent generál |

## Most (kezdőlap)

- Mindig a következő lépés egy nagy gombbal: **Kiforgatás** (ha egy kötés elérte a küszöböt) → **Öntés indítása** → **Öntés kész**.
- Öntés indítása: a mára tervezett öntést indítja, ha van, különben új feladatot nyit; a napot is elindítja.
- Öntés kész: darab mintánként (+/−); ebből lezárulnak a feladatok, indul a kötés minden aktív szenzorral (48 h küszöb), és a doboz automatikája átáll rá.
- Kiforgatás: a sablonban maradt darabokból javaslat (panel 12-esével raklapra, oszlop darabra), átírható; egy gombbal rögzít, címkét nyomtat, és ha minden kint van, lezárja a kötést.
- Mellette: kötődoboz most, heti cél (6 000 Ft/öntött elem, 750 000 Ft/hét, napi 25 elem vonallal), sablonban lévő kötések.
- Kiforgatáskor előbb a nem teli (12 alatti, raktáron lévő) raklapok egészülnek ki ugyanabból a mintából, utána új raklapok; a kiegészített raklap új címkét kap. A raklap kötésenkénti részeit a `pallet_parts` tábla tartja (a kötés kiürülését ebből számoljuk).
- API: `GET /api/now`, `POST /api/now/pour-start`, `/api/now/pour-finish`, `/api/now/pour-cancel`, `/api/now/demold/:id` (`src/now.js`).

## Napi lap

- Nézetek: Nap / Hét / Hónap. A nap fejléce mutatja az állapotot (Terv → Folyamatban → Lezárva), a terv teljesítését és egy idővonalat (nap, munkások, öntések). Hét nézetben a feladat áthúzható másik napra.
- Reggel: tervezett feladatok (öntés mintával és darabbal, kiforgatás, mosás, telepítés projekthez, egyéb).
- Öntés: *Öntés indítása* rögzíti a kezdést; *Öntés lezárása* az öntött darabot és a befejezést, és innen indul a kötés (vagy egy nyitott kötéshez adható).
- Kiforgatáskor a kötésnél a raklapok darabszáma; a kötés kártyája mutatja az öntött és a kiforgatott darabot.
- Munkások: érkezés/távozás (HH:MM), szünet; bér órabér, napidíj vagy darabbér szerint, a rögzítéskori díjjal. Kézzel felülírható.
- Napzárás: a nem lezárt tervek „nem készült el” állapotba kerülnek; a nem/részben kész feladatok maradéka átkerülhet a következő napra.
- Egyenleg munkásonként: megdolgozott bér − (bér + előleg + kölcsön) + visszafizetés.

## Érlelés

- Minden mérés eltárolódik; egy *érlelés* egy kezdési időpont és a hozzá rendelt szenzorok.
- A kiforgatási döntést a **legkevésbé érett próbatest** adja; a levegő-szenzor csak tájékoztat.
- 20 percnél hosszabb adatkiesést nem töltünk ki: ott az érettség nem nő (óvatos hiba), és a felület jelzi.
- A küszöb alapból 48 óra egyenértékű kor; laboros kalibrációig becslés.
- Szenzoronként kalibrációs eltolás állítható (jeges vizes próba).

## Kötődoboz automatika

- Egy kötés vezérelheti a dobozt (új kötésnél jelölőnégyzet, vagy a kötés „Automatika ezen a kötésen” gombja). Állapota a `meta` táblában: `box_control`, beállításai: `box_settings`.
- Fázisok a kötés kezdetétől: **várakozás** (alapból 3 óra, csak fagyvédelem 10 °C-ig) → **felfűtés** (12 °C/óra, a felfűtés indulásától és a leghidegebb pont akkori hőmérsékletétől) → **tartás** (32 °C), amíg a döntő próbatest el nem éri a küszöböt → **hűtés** (szabályozott: a levegő-cél a hűtés indulásakor mért átlagról egyenletesen csökken `cool_end_c`-ig `cool_h` alatt; a ventilátor hűt, ha túl meleg, a fűtő visszafog, ha túl gyorsan hűl; kézzel is indítható) → **kész**.
- A döntés a Pi 10 mp-es dugalj-jelentésénél születik (`/device/plugs`), a doboz levegő-szenzorai alapján (a Nubila-állomás nem számít). Ha a kötésben nincs próbatest, a küszöböt a leghidegebb levegő-szenzor érettsége adja.
- A leghidegebb levegő-szenzorra szabályoz; ha a legmelegebb eléri a 40 °C-ot, a fűtő szünetel, 45 °C-nál a ventilátor is BE. 3 percnél régebbi mérésnél a fűtő KI; a Shelly a Pi kiesésekor 2 perc múlva magától lekapcsol.
- Kézi kapcsolás vagy a kötés lezárása leállítja az automatikát.
- Ehhez a Pi percenként mér (`SAMPLE_SEC=60`).
- **Helyi tartalék:** a szerver minden `/device/plugs` válaszban elküldi az automatika beállításait (`local`); a Pi ezt elmenti (`/home/admin/jedbet-box.json`). Ha a szerver 30 mp-ig nem elérhető (nincs net, Cloudflare-hiba, kimerült D1-keret), a Pi ugyanazzal a logikával maga vezérli a dobozt a helyi mérésekből (hűtést nem csinál; 36 óra szerverkapcsolat nélkül leáll), és amint a szerver visszatér, átadja neki.

## Kötés fül (public/kotes.js, GET /api/box/overview)

- A doboz most: fázissor (múlt és terv időpontokkal), levegő, cél, beton, kötés %, fűtés/ventilátor (kézi kapcsolás rákattintva).
- Kiforgatás: az öntés lezárásakor az időre kért hűtés az alap kiforgatási időre áll (`meta.demold_default`, alapból másnap 08:00; ha 8 órán belül lenne, egy nappal később). Előrejelzés: a döntő szenzor mostani üteméből mikor éri el a küszöböt, és hány % lesz a hűtés indulásakor.
- Grafikon: szenzorok, célgörbe (a terv szaggatva a kiforgatásig), fűtés/ventilátor sávok a `plug_log` táblából (csak kapcsoláskor ír), kötés % a jobb tengelyen.
- Doboz rajza: `meta.sensor_layout` (x bal→jobb, y elöl→hátul, z padló→plafon, 0–1), a Beállításokban állítható.
- Fűtő: minimális be/ki idő (`min_cycle_min`, alapból 4 perc); a maximum miatti szünet után 2 °C-kal alatta indul újra. Biztonsági leállás ezt felülírja. (A Pi helyi tartalék-vezérlése még a régi logikát használja.)

## Munkák (src/jobs.js, public/munkak.js)

- Állapotok: Érdeklődő → Felmérés → Ajánlat kiment → Megrendelve → Telepítés → Kész (+ Elveszett). Lezárt = elveszett, vagy kész és kifizetve.
- Felmérés = szakaszlista (`job_sections`): kerítés vagy kapu (kimarad). Kerítésszakaszonként 2 m-es mezők, mezőnként 4 panel, 2 végoszlop (sarokban is: ott 2 végoszlop áll), rövid utolsó mezőnél vágott panel.
- Pénz: ár/m (alap 30 000), kedvezmény, ajánlói jutalék/m (alap 1 000), befizetések (`job_payments`); „marad a munkán” = ár − anyag (3 000 Ft/m becslés) − munkabér − jutalék.
- Anyag: igény vs. lefoglalt (`pallets.job_id`, állapot Lefoglalt) vs. szabad raktár; hiány → öntési napok (25 elem/nap).

## Teszt mód (jedbet.xyz/teszt)

- Ugyanaz a felület a `DB_TEST` (jedbet-gyartas-teszt) adatbázison; sárga sáv jelzi. A Pi-végpontok (/device/*) csak az éles adatbázist használják, így a Pi, a Shelly és a nyomtató sosem kapcsolódik a teszthez.
- Sáv gombjai: *Éles adatok átmásolása* (mérések nélkül; a nyitott kötésekhez szimulált mérést és fűtésnaplót generál), *⏩ +2 / +8 óra* (a nyitott kötés kezdete korábbra kerül, a mérések újragenerálódnak). `src/sim.js`.
- Új migrációt a teszt adatbázisra is le kell futtatni.

## Élő nézet (családnak)

- `https://doboz.jedbet.xyz/<kulcs>` (régi forma: `jedbet.xyz/device/elo?k=<kulcs>`): egyszerű, mobilra szabott, csak olvasható oldal (hőmérséklet, fűtés, kötés %, 6 órás grafikon), 30 mp-enként frissül.
- A link a Kötés fülön (Automatikus vezérlés → Élő nézet a családnak) hozható létre, cserélhető, megszüntethető. A kulcs a `meta.live_key`-ben van.
- A `doboz.jedbet.xyz` aldomain nincs Access mögött, és ott a Worker csak az élő nézetet szolgálja ki; a Pi tokenjével nem érhető el, és a Pi végpontjai sem a kulccsal.

## D1 napi keret (ingyenes csomag: 5 millió sorolvasás, 100 ezer sorírás naponta)

- A kötések érettségét a `run_sensor_cache` tábla tárolja kötésenként és szenzoronként; egy lekérés csak az utolsó feldolgozott mérés utáni újakat olvassa, a lezárt kötések semmit. Ha a Pi pufferéből utólag régebbi mérés érkezik, az érintett bejegyzést eldobjuk, és a következő lekérés újraszámolja.
- Az élő nézet csak az első betöltéskor kéri a 6 órás ablakot, utána `?since=`-szel csak az új perceket.
- A Pi 10 mp-es jelentéséből a `meta` sorokat csak változáskor vagy percenként írjuk.
- Mérés helyben: `node bench.mjs` jellegű mérőpaddal (miniflare `meta.rows_read`). Tipikus értékek: kötéslista ~300 sor, élő nézet frissítés ~50, Pi-jelentés ~15 — napi összesen jóval 1 millió alatt.

## Beállítás

Worker → Settings → Variables and Secrets:

- `ACCESS_TEAM_DOMAIN` (szöveg): pl. `jedbet.cloudflareaccess.com`
- `ACCESS_AUD` (szöveg): az Access-alkalmazás „Application Audience (AUD) Tag”-je
- `DEVICE_TOKEN` (titok): amit a `pi/install.sh` kiír
- `NUBILA_EMAIL`, `NUBILA_PASSWORD` (titok): a Nubila-fiók belépési adatai. A Worker ezzel kér tokent (`POST /api/v1/login`), a D1 `meta` táblában tartja, és lejáratkor magától újra belép.
- `NUBILA_TOKEN` (titok, opcionális): kézzel szerzett token, ha nincs belépési adat megadva (kb. 90 napig él; a fejléc 10 nappal előtte szól)
- `NUBILA_DEVICE_SN`: az állomás sorozatszáma (a `wrangler.jsonc`-ben)

A Nubila-állomást (a Nubila „Hyperlocal Weather API for Prediction Market” leírása szerint) a `GET https://api.nubila.ai/api/v1/weather/device/{SN}?limit=1` végpontról olvassuk (Bearer token), 10 percenként cronnal mentve „Nubila állomás” levegő-szenzorként.

Cloudflare Access: egy self-hosted alkalmazás a `jedbet.xyz`-re (engedélyezett e-mail-címekkel),
és egy második a `jedbet.xyz/device/*` útvonalra **Bypass** szabállyal, hogy a Pi elérje.
A Worker a Pi-t a tokennel, a böngészőt az Access JWT-vel ellenőrzi; hiányzó beállításnál mindent elutasít.

## Fejlesztés

```bash
npm install
printf 'DEV_NO_AUTH=1\nDEVICE_TOKEN=valami-legalabb-24-karakter-hosszu\n' > .dev.vars
npm run db:local && npm run dev
```

Séma-változás: új fájl a `migrations/` alá. Az éles D1-ben nincs `d1_migrations` napló (a sémát kézzel vittük fel), ezért az új migrációt közvetlenül kell lefuttatni rajta (`wrangler d1 execute jedbet-gyartas-db --remote --file migrations/000X_….sql`), nem `migrations apply`-jal.
