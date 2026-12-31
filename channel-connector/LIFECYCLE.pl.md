# Manifest, doctor i cykl życia

Jak niezależny konektor deklaruje, co robi, sprawdza się bez zapisu i wykonuje wstrzymanie, wznowienie, synchronizację i odzyskiwanie zlecone z Cmssy. English: [LIFECYCLE.md](./LIFECYCLE.md).

Wszystko tutaj jest dodatkiem. Konektor, który ma tylko klucz integracji, działa bez zmian: nie potrzebuje manifestu, odcisku ani gwarancji i nie dostaje automatycznego transferu stanu. Źródła normatywne to [manifest v1](../manifest/README.md), [runtime v1](../runtime/README.md) i [kontrakt dowodu wycofania](./WITHDRAWAL.pl.md). Ta strona nie dodaje do nich żadnej reguły.

## Wymagania

- Node.js 22.12 lub nowszy. `npm test` uruchamia też próbę trybu zarządzanego, która wymaga 22.13.
- Kroki offline nie wymagają instalacji: bez konta, bez klucza i bez sieci po sklonowaniu repozytorium.
- Prawdziwy workspace wymaga klucza integracji i przypiętej wersji SDK z [README](./README.md#connect-a-workspace).

## Przejście od czystego klona

### 1. Offline

```sh
git clone https://github.com/cmssy-io/connectors.git
cd connectors/channel-connector
npm run demo
npm run doctor -- --offline
npm run lifecycle
npm run conformance
npm run withdrawal
```

| Polecenie | Pokazuje |
| --- | --- |
| `npm run demo` | Jeden cykl życia oferty wobec Cmssy w pamięci |
| `npm run doctor -- --offline` | Manifest wobec schematu i silnika. Klucz nie jest używany |
| `npm run lifecycle` | Sesję runtime: wstrzymanie, wznowienie, synchronizację, pauzę, utraconą odpowiedź, restart i odzyskiwanie. Dodaj `-- --managed` dla trybu hostowanego |
| `npm run conformance` | Fixtures dostawcy, odzyskiwania, wycofania i cyklu życia |
| `npm run withdrawal` | Każdy fixture wycofania i jego werdykt |

Wszystko działa na symulacjach. Wynik pozytywny pokazuje, jak konektor decyduje. Nie pokazuje, co zrobił marketplace.

### 2. Własny workspace

Użyj własnego, pustego workspace testowego. W `CMSSY_API_URL` podaj adres HTTPS serwera integracji z końcówką `/graphql`. Konektor odrzuca publiczny adres `/public/<orgSlug>/<workspaceSlug>/graphql`. Symulator marketplace działa lokalnie na dysku i nie łączy się z kontem sprzedawcy.

1. **Operator** konfiguruje kanał, połączenie, klucz i konto jak w [przewodniku](./GUIDE.pl.md#konfiguracja-operator). Nadaj zakresy z sekcji [Uprawnienia](#uprawnienia) i nic więcej.
2. `npm run doctor` czyta i porównuje. Nigdy nie zapisuje.
3. `npm run sync` zapisuje do Cmssy i do symulatora. Uruchamiaj tylko na workspace testowym.
4. **Operator** może zatwierdzić manifest przez [API instalacji](../CONTRACT.md#installation-api). Aby włączyć sterowanie runtime, nadaj `connector:runtime` na połączeniu i kluczu przed utworzeniem poniższego powiązania. Jeśli zatwierdzasz tylko manifest, pomiń `runtimeStreams` i krok 5. Użyj bieżącej rewizji przypisania ofert, przejrzyj [manifest.json](./manifest.json) i zatwierdź odcisk zwrócony przez przegląd.

```json
{
  "connectorId": "channel-reference",
  "version": "1.0.0",
  "hostingMode": "SELF_HOSTED",
  "environment": "SANDBOX",
  "accountId": "<SalesAccount id>",
  "listingsRevision": 1,
  "runtimeStreams": ["LISTINGS"]
}
```

5. Dopiero po zatwierdzeniu `LISTINGS` w `runtimeStreams` i nadaniu `connector:runtime` na połączeniu i kluczu ustaw `CMSSY_FINGERPRINT` na zatwierdzony odcisk. Uruchom ponownie `npm run doctor`, aby odczytać generację runtime i sprawdzić każdą zadeklarowaną operację bez zapisu.

### Bezpieczne ustawienia domyślne

- Sesja runtime startuje wstrzymana. Przejęcie sesji ani heartbeat niczego nie uruchamiają.
- Brak zadeklarowanej gwarancji oznacza brak automatycznego transferu. Zadeklarowana to nadal tylko deklaracja.
- Doctor wysyła wyłącznie zapytania i nie przejmuje sesji.
- Próba trybu zarządzanego i weryfikator wycofania przyjmują tylko `SANDBOX`.
- Cykl życia nie ma w CLI przełącznika na żywo. Host podłącza go świadomie.

## Manifest

[manifest.json](./manifest.json) deklaruje pięć poleceń ofertowych silnika w ich wersjach kontraktu, z minimalnymi uprawnieniami i bez sygnałów. O poprawności decyduje wyłącznie [schema.json](../manifest/schema.json).

- Zwykły JSON, najwyżej 64 KiB, czytany przed jakimkolwiek kodem adaptera. Bez tokenu, adresu URL i wartości konfiguracji.
- `readManifest(path)` i `validateManifest(value)` sprawdzają go wobec schematu bez instalowania czegokolwiek. Nieznane im słowo kluczowe schematu to błąd, nigdy zaliczenie.
- Import ofert nie jest operacją manifestu v1. Pozostaje zakresem klucza (`listings:import`).
- Dla własnego pliku: `CONNECTOR_MANIFEST=./my-manifest.json npm run doctor -- --offline`.

## Doctor

```text
UNVERIFIED   NONE     workspace                        offline: no key was used and nothing was contacted
PASS         VERIFIED manifest schema                  channel-reference 1.0.0, 5 operations
PASS         VERIFIED manifest vs engine               every declared operation is carried out at its contract version
UNVERIFIED   NONE     runtime                          offline: run `npm run lifecycle` for the simulated session
NO_GUARANTEE NONE     withdrawal guarantee             none declared: key-only keeps working, withdrawal stays UNKNOWN KEY_ONLY_CLIENT
automatic transfer: never on this report. Cmssy verifies withdrawal evidence itself.
```

| Status | Znaczenie |
| --- | --- |
| `PASS` | To uruchomienie samo to zaobserwowało |
| `WARN` | Zaobserwowane i wymaga uwagi |
| `FAIL` | Odmowa, zły format albo sprzeczność. Kod wyjścia jest niezerowy |
| `UNVERIFIED` | Nie da się sprawdzić bez zapisu albo nie skonfigurowano |
| `CLAIM` | Klasa gwarancji, którą ktoś zadeklarował. Tutaj nieudowodniona |
| `NO_GUARANTEE` | Nic nie zadeklarowano albo dostawca nie wystawia kwitu |

| Dowód | Znaczenie |
| --- | --- |
| `VERIFIED` | Doctor odczytał to lub porównał w tym uruchomieniu |
| `CLAIMED` | Wzięte z manifestu albo z `CONNECTOR_GUARANTEE_CLAIM` |
| `NONE` | Ani jedno, ani drugie |

| Zmienna | Zastosowanie |
| --- | --- |
| `CONNECTOR_MANIFEST` | Ścieżka innego manifestu. Domyślnie `manifest.json` |
| `CMSSY_FINGERPRINT` | Zatwierdzony odcisk, 64 małe znaki szesnastkowe. Bez niego runtime zostaje `UNVERIFIED` |
| `CONNECTOR_GUARANTEE_CLAIM` | `SOURCE_RECEIPT`, `READBACK` albo `NONE`. To, co dostawca ma rzekomo obsługiwać |

- `manifest vs engine` kończy się błędem, gdy manifest deklaruje operację, wersję kontraktu albo sygnał, których silnik nie wykonuje.
- Z odciskiem doctor wysyła `integration.runtimeGeneration` i `integration.connectorAllowed`, oba jako zapytania. Preflight nie daje prawa do zapisu.
- Gwarancja nigdy nie osiąga `PASS`. Kwit potwierdza tylko weryfikator po stronie serwera, w czasie działania, dla każdego zapisu. `automaticTransfer` ma zawsze wartość `false`.
- Starszy klient widzi te same kontrole co zawsze. Brakujące ustawienia dają `UNVERIFIED`, nie `FAIL`.

## Cykl życia

```js
import { createLifecycle } from "./src/lifecycle.mjs";

const lifecycle = createLifecycle({ connector, execute, fingerprint }); // one per boot
await lifecycle.claim();
await lifecycle.turn(); // one pass: poll, run what is allowed, report
lifecycle.status(); // { claimed, stopped, desired, command, unknown, intake, unresolved }
```

`execute(query, variables)` to uwierzytelniony transport klucza integracji. Do sterowania runtime worker używa wyłącznie `runtimeGeneration`, `claimRuntime`, `pollRuntime` i `reportRuntime`. Konektor referencyjny obsługuje jeden strumień, `LISTINGS`, a w jednym `turn()` wykonuje najwyżej jedno ograniczone `sync()`.

Własny `runOnce` przyjmuje funkcję `check(stream, gate)`. Tuż przed przejęciem komendy lub nowym zapisem wywołaj `await gate()`. Wstrzymaj pracę po wyniku fałszywym lub błędzie. Po odczycie sprawdź ponownie termin ważności komendy. Wywołanie `worker.poll()` w środku funkcji zwróci `BUSY`.

Wywołania GraphQL operatora dla powiązania, przeglądu, zatwierdzenia, wznowienia, wstrzymania i unieważnienia klucza, ze zmiennymi i rewizją potrzebną w każdym kroku, są w [transkrypcie instalacji](./GUIDE.pl.md#niezależna-instalacja-operator-i-worker). `PAUSE` i `RESUME` sterują tylko workerem. Wstrzymany worker nadal wysyła sygnały życia. Po unieważnieniu klucza zatrzymuje się i rusza ponownie dopiero po nowym uruchomieniu.

| Sytuacja | Raport |
| --- | --- |
| Wstrzymany albo jeszcze bez `RESUME` | Heartbeat. Nic się nie uruchamia |
| Przebieg, także taki, który nic nie zmienił | `SUCCESS`, potwierdzony |
| Jednoznaczna odmowa z Cmssy | Próbka z błędem: `AUTH_FAILED`, `RATE_LIMITED`, `UNAVAILABLE`, `INVALID_DATA` albo `FAILED` |
| Brak odpowiedzi, gdy żadne polecenie nie jest po przejęciu | `UNAVAILABLE` |
| Brak odpowiedzi po przejęciu polecenia albo polecenie zostawione operatorowi | `UNKNOWN`. Przyjmowanie pracy się zamyka |
| Strumień, którego konektor nie obsługuje | `FAILED`, nigdy `SUCCESS` |
| Stan albo pole, których ten klient nie zna | Worker się zatrzymuje |
| `RECOVER` | Odczytuje decyzję operatora także po przerwanym zapisie lub raporcie. Worker zarządzany sprawdza po restarcie również trwałe wpisy. Potwierdza dopiero po rozliczeniu wszystkich operacji. `UNKNOWN` zostaje |

Ukończony skan może wykazać zero zmian. Brak wyniku i timeout nigdy nie są sukcesem. Ponowienie i restart pozostawiają stan `UNKNOWN`.

## Przykłady odzyskiwania

| Co się stało | Co zrobić |
| --- | --- |
| Zapis nie dostał odpowiedzi i nie zostawił śladu | Nic nie jest wysyłane ponownie. Operator sprawdza marketplace i rozstrzyga polecenie przez `reconcileCommand` jak w [przewodniku](./GUIDE.pl.md#pułapki-i-odzyskiwanie). Potem menedżer zleca `RECOVER`, a worker odczytuje decyzję |
| Worker padł albo stracił dzierżawę | Uruchom nowy proces. Przejmuje sesję z bieżącą generacją i dziedziczy `unknown` |
| Runtime odmawia workerowi | Worker zatrzymuje się i nie przejmuje sesji ponownie. Sprawdź zakres `connector:runtime` i to, czy ponowne powiązanie zmieniło odcisk, po czym uruchom go z zatwierdzonym |
| Cmssy było niedostępne podczas odczytu | Próbka ma `UNAVAILABLE`. Następny przebieg czyta ponownie |
| Sygnał zaginął albo przyszedł dwa razy | Nic. Skan `openCommands` znajdzie polecenie |
| Dziennik zaginął albo został odtworzony z kopii | Ręcznie zatrzymaj wszystkie procesy zapisujące. W trybie zapisu lokalny `openJournal` przyjmuje odtworzony plik, a gdy go brakuje, tworzy nowy. Tylko [magazyn postępu](../CONTRACT.md#handoff) automatycznie blokuje zapis po odtworzeniu. Sprawdź niepewne wyniki na podstawie niezależnych danych z marketplace i rozstrzygnij otwarte polecenia, zanim ponownie uruchomisz jeden proces zapisujący |

## Zarządzany i zewnętrzny

| | Zarządzany (`MANAGED`) | Zewnętrzny (`SELF_HOSTED`) |
| --- | --- | --- |
| Kto uruchamia workera | Host Cmssy Connectors | Ty |
| Dane logowania do marketplace | [Sejf](../credentials/README.md) hosta | Twoje. Nigdy w manifeście ani w Cmssy |
| Postęp | Wspólny magazyn z dzierżawą, zobacz [MANAGED.md](./MANAGED.md) | Lokalny dziennik, jeden proces na konto |
| Zapisy na żywo | Tylko próba w syntetycznym sandboksie | Twoja decyzja, na własnym koncie |
| Próbki zużycia | Mierzone przez hosta | Deklarowane samodzielnie |

Wspólne dla obu: manifest, zatwierdzenie i jego odcisk, cztery operacje workera, start we wstrzymaniu i reguła, że `UNKNOWN` rozstrzyga wyłącznie operator. Tryb hostingu jest częścią powiązania, więc jego zmiana to nowe zatwierdzenie i nowa sesja.

## Uprawnienia

W tym przykładzie zacznij od zakresów obsługi poleceń. Dodaj zakresy dla włączanych funkcji. Przy dostawie sygnału serwer sprawdza połączenie docelowe. Odczyt polecenia po dostawie nadal wymaga klucza z `listings:commands`.

| Krok | Połączenie i klucz | Tylko połączenie |
| --- | --- | --- |
| `doctor` i `sync` dla wszystkich poleceń | `listings:schema`, `listings:commands`, `catalog:content`, `sales:import` | - |
| Import ofert | `listings:import` | `listings:sync` |
| Sterowanie runtime | `connector:runtime` | - |
| Sygnał `listing.command` | - | `listings:commands` |
| Sygnał `listing.changed` | - | `events:read`, `listings:read` |

Nadanie `connector:runtime` wymaga uprawnienia `integrations:manage`.
Nadanie `events:read` wymaga uprawnienia `webhooks:view`. Pozostałe uprawnienia osoby nadającej zakresy oraz dostępne pola opisuje [przewodnik](./GUIDE.pl.md#zakresy).

Tylko operator może używać `integration.bindConnector`, `reviewConnector`, `approveConnector`, `runtime`, `requestRuntime`, `listing.reconcileCommand` i `listing.createSignalEndpoint`.

## Weryfikacja sygnałów

Sygnały są opcjonalne, a konektor referencyjny odpytuje. Jeśli Twój adapter je subskrybuje, zweryfikuj każdą dostawę, zanim na nią zareagujesz.

```js
import { verifySignal } from "./src/index.mjs";

const signal = verifySignal({ secrets, header: request.headers["x-cmssy-signature"], body: rawBody });
if (!signal) return reply(400);
```

- Nagłówek ma postać `t=<ms>,v1=<hex>` z czasem w milisekundach. Każde `v1` to HMAC-SHA256 z `<t>.<body>` po surowej treści pod jednym aktywnym sekretem. Podczas rotacji są dwa.
- Weryfikuj surową treść przed jej parsowaniem. Treść sparsowana i zserializowana ponownie nie przejdzie weryfikacji.
- Dostawa starsza albo nowsza niż pięć minut jest odrzucana. To okno jest ustawieniem domyślnym tej implementacji referencyjnej.
- Koperta to `{ id, event, createdAt, data }`. Zapisz `id` i odrzuć powtórkę.
- Zweryfikowany sygnał niczego nie autoryzuje. Odczytaj polecenie kluczem i nadal skanuj `openCommands`.
- Sekret jest pokazywany raz, gdy operator tworzy endpoint. Trzymaj go poza manifestem, dziennikiem i logami.
- Manifest z subskrypcjami nie przechodzi `manifest vs engine`, dopóki Twój adapter nie weryfikuje sygnałów: przekaż `{ operations, signals: true }` jako silnik do `manifestChecks`.

## Migracja

1. **Sam klucz.** Niczego nie zmieniaj. Bez manifestu i odcisku każda ścieżka działa jak dotąd.
2. **Manifest.** Dodaj plik, uruchom doctora offline i poproś operatora o zatwierdzenie. Zatwierdzenie nie nadaje żadnego zakresu.
3. **Runtime.** Dodaj `connector:runtime` i `runtimeStreams`, zatwierdź nowy odcisk. Sesja startuje wstrzymana, dopóki menedżer jej nie wznowi.
4. **Gwarancja.** Deklaruj klasę tylko wtedy, gdy dostawca ją obsługuje. Dopóki serwer nie potwierdzi kwitu, wynik to `UNKNOWN`.
5. **Zmiana hostingu, wersji albo konta.** To nowe powiązanie i nowy odcisk. Stary jest odrzucany. Najpierw zatrzymaj starego zapisującego i postępuj według [przekazania](../CONTRACT.md#handoff).

Aby wrócić do synchronizacji samym kluczem, zatrzymaj workera runtime i wyłącz jego automatyczny restart. Sprawdź w marketplace wyniki trwających zapisów i rozstrzygnij otwarte polecenia, zanim uruchomisz jeden proces zapisujący z samym kluczem. Po usunięciu `CMSSY_FINGERPRINT` jedyną zmianą jest pominięcie kontroli runtime i preflight w `npm run doctor`. Worker i zatwierdzenie na serwerze pozostają bez zmian. Nie ustalono daty końca obsługi samego klucza.

## Dowód

```sh
npm run conformance
npm run lifecycle:mutants
LIFECYCLE_ADAPTER=./my-lifecycle.mjs node --test conformance/lifecycle.test.mjs
CONFORMANCE_PROVIDER=./my-provider.mjs npm run conformance
```

Fixtures cyklu życia działają dla obu trybów hostingu. `lifecycle:mutants` usuwa po jednym zabezpieczeniu w kopii i każde usunięcie musi zaczerwienić fixtures. Scenariusze dostawcy opisuje [Conformance](./conformance/README.md).

## Ograniczenia

- Doctor nie może udowodnić gwarancji, a manifest v1 nie ma na nią pola. Klasę podaje host.
- Gdy dostawca potwierdzi przyjęcie żądania i wyznaczy kolejny odczyt, worker zgłasza `UNAVAILABLE` i liczbę oczekujących operacji. Niepewny wynik oznacza `UNKNOWN` i wymaga wyjaśnienia. Pauza może zatrzymać niewysłaną komendę.
- `verifySignal` jest sprawdzany wobec zamrożonego wektora podpisu, nie wobec dostawy na żywo.
- Nic tutaj nie działa na prawdziwym marketplace.
