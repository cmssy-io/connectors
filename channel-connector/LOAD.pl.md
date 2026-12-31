# Symulacja obciążenia i wznowień offline

[English](./LOAD.md)

Syntetyczna, offline, deterministyczna. Bez bazy, sieci, danych dostawców i
prawdziwego zegara. Liczby opisują ten model, nie są cennikiem, SLO ani
gwarancją. Wszystkie parametry w `load/params.mjs` są SYNTETYCZNYMI wartościami
zastępczymi, tak opisanymi w każdym rekordzie (`config.modelLabel`) i w wyniku
polecenia.

```
npm run load                           # smoke, około sekundy
npm run load -- --matrix --dry-run     # tylko plan
npm run load -- --matrix --allow-large # 2940 przebiegów, 5k/10k/20k SKU x 2 oferty, 30 seedów
npm run load:mutants                   # usunięta kontrola w kopii musi czerwienić testy
node --test --test-concurrency=1 load/load.test.mjs
```

Dwie organizacje (główna i niezależna kontrolna, osobno i na wspólnych
workerach), pełny import i doba różnicowa oraz 429, przerwa API, wyczerpanie
limitu z resetem okna, ubicia i restarty. Niezależny odbiorca i oracle sprawdzają
ślad, nie deklaracje łącznika. Wstrzyknięte błędy muszą zostać wykryte, po nazwie.

## Co jest symulowane

- Jedna oś czasu zdarzeń. Tura to trzy chwile: żądanie dociera do marketplace,
  wraca odpowiedź, łącznik zatwierdza. Stan łącznika zmienia się tylko przy
  zatwierdzeniu; inne bindingi w tym czasie pracują dalej i nic z tego nie widzą.
  Nic nie jest wysyłane na podstawie wyniku przed jego zatwierdzeniem, a przebieg
  nie kończy się przed ostatnim zatwierdzeniem.
- Przebieg trwa cały horyzont (DELTA 24 h, FULL 2 h), także bez ruchu; puste
  odpytania liczą się jak każde inne. Praca zostawiona po horyzoncie to drenaż,
  raportowany osobno (`sim.drainMs`, `units.horizon` / `units.drain`).
- Niedobór: domyślnie `workers` to 2 na 4 bindingi; `lowQuota` to 2 na okno,
  poniżej 4 odpytań na minutę, więc błąd QUOTA wyczerpuje limit także w DELTA.
- Odwzorowanie `progress` (test pada, gdy zmieni się źródło): restock nigdy nie
  anuluje zakolejkowanego zerowania; od trzeciej porażki z rzędu binding czeka co
  najmniej 60 s od odpowiedzi; nic nie jest zatwierdzane po wygaśnięciu dzierżawy
  (zatwierdzenie odrzucone, odpowiedź liczy się jako utracona); zapis bez
  odpowiedzi jest wstrzymany i sprawdzany odczytem pokwitowania, nigdy nie
  ponawiany na ślepo. Zapis niewykonany wychodzi ponownie pod tym samym kluczem.
- Żądanie wykonane bez odpowiedzi jest zapisane jako `lost:true` i policzone
  (`answersLost`, `lostApplied`).

## Czego oracle nie bierze na słowo

- Prawda o zamówieniu jest liczona od nowa ze sprzedaży, restocków i stanu, nie z
  `alloc` / `short` łącznika. Interwencje muszą odpowiadać zamówieniom naprawdę
  niedoborowym. Stan końcowy każdej oferty, także SKU z niedoborem, jest porównywany.
- Podwójny skutek oceniany jest po zamiarze za kluczem: inny klucz dla tego samego
  ładunku bez sprzedaży lub restocku pomiędzy to ten sam zamiar. Rozliczenie liczy
  zamiary, więc nowy klucz po utraconej odpowiedzi daje `DUP_INTENT` i `METER`.
- Zerowanie potwierdza odczyt zaczęty w `tStart + k * controlReadMs`, trwający
  `controlReadCostMs`; liczy się tylko, gdy odpowiedź przyjdzie w `finalObserveMs`
  po końcu przebiegu. Nic nie jest wnioskowane poza tym oknem. Nadsprzedaż
  przycina się do zera, dla epizodów i księgi tak samo.
- Ekspozycja błędu: zażądany błąd, który niczego nie dotknął (brak 429 z burzy,
  odmowy awarii, odmowy limitu, ubicia, restartu), kończy przebieg
  (`FAULT_UNEXPOSED`), chyba że nie dotyczy układu. Liczniki w `exposure`.
- Kontrola, której nie da się podłożyć, rzuca błąd; nigdy nie przechodzi po cichu.

Spadek stanu do zera w trakcie zapisu zachowuje priorytet nawet po dostawie.
Po odmowie lub braku potwierdzenia wysyłki ponownie ustalamy stan docelowy.
Odczyt potwierdzenia zwiększa liczbę prób transportowych bez dodatkowej operacji
logicznej. Restart procesu i przerwanie pracy pojedynczego workera to osobne
awarie. Ziarna losowania są 32-bitowymi liczbami całkowitymi bez znaku.

## Wyjście

- `--out` surowe rekordy, linia na przebieg (`cmssy-load-run/1`).
- `--events` jeden NDJSON na przebieg, wystarczający do odtworzenia bez
  generatora: `RUN` (konfiguracja, model), `INIT` (stan początkowy i zaplanowane
  restocki), `REQ`, `EFFECT`, `SALE`, `AVAIL`, `JOB` (przejścia kolejki z
  głębokością), `COMMIT`, `COMMIT_REFUSED`, `KILL`, `RESTART`, `CLAIMS` (księga,
  licznik, interwencje, szczyt), `SCAN` (odczyt końcowy), `END`. Numer linii to
  `i`. `replayRun` odbudowuje przebieg.
- p95 metodą najbliższej rangi, zawsze z licznością. Zerowanie bez potwierdzenia
  przerywa przebieg.
- Progi (`aggregate`) odrzucają nieudane przebiegi, mieszane modele i powtórzone
  seedy. Seedy i liczności muszą być liczbami całkowitymi; `pageSize` musi
  przekraczać `orderOverlap`.

Polityka harmonogramu z `progress` jest odwzorowana, nie uruchamiana (wymaga MongoDB).
