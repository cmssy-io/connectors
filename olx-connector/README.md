# OLX Polska i Cmssy

Konektor działa jako osobny proces Node.js 22.13+ obok [channel-connector](../channel-connector). Kod Cmssy pozostaje bez zmian. Przed akceptacją aplikacji przez OLX można przeprowadzić pełną symulację poniżej. Publiczny klient Partner API udostępnia tylko odczyt. Wysyłanie ofert i zapisywanie sprzedaży pozostają odłączone od prawdziwych kont.

## Pierwsze uruchomienie

Z katalogu olx-connector w repozytorium connectors uruchom

```sh
npm ci
npm run demo
npm run lifecycle
npm test
npm run typecheck
npx playwright install chromium
npm run browser
```

- **demo** odczytuje 103 ogłoszenia. Dwa przebiegi importu w różnej kolejności powinny dać 102 aktywne oferty i 101 stałych cen. READY oznacza zgodność dwóch odczytów.
- **lifecycle** publikuje testowe etui, zmienia cenę z 29,99 na 31,99 zł, rozlicza dwie sprzedane sztuki, zeruje zapas i zatwierdza jego zwiększenie. Oczekiwane stany to 5, 3, 0 i 4. Symulator używa wspólnego mechanizmu poleceń, dziennika na dysku i modelu Cmssy. Adres ruchu zapisu to zarezerwowana domena olx.invalid, a transport obsługuje go w pamięci.
- **browser** sprawdza zgodę i odmowę w Chromium offline. Działa prawdziwy serwer lokalny, test zastępuje dostawcę OAuth i wymianę tokenów. Test sprawdza nagłówek przekierowania i przechodzi pod ten adres jawnie.
- **contract** przyjmuje schemat administracyjny GraphQL na standardowym wejściu. Waliduje dokumenty i zmienne wysyłane przez SDK, bez uruchamiania resolverów.

```sh
npm run contract < /path/to/cmssy/apps/backend/schema.graphql
```

## Dostęp do OLX

[Rejestracja i dostęp](https://developer.olx.pl/docs/getting-access-to-api) · [Autoryzacja](https://developer.olx.pl/docs/authorization-in-api) · [Partner API](https://developer.olx.pl/api/doc) · [Zmiany statusów](https://developer.olx.pl/docs/status-synchronization) · [Testowanie](https://developer.olx.pl/docs/faq)

1. Użyj dedykowanego sprzedawcy i izolowanego workspace’u. Przypisz do integracji konto marketplace `olx` z numerem sprzedawcy. Integracja i klucz potrzebują `sales:import` do sprawdzenia powiązania i `listings:read` do odczytu kontraktu. Wybierz zaufany administracyjny adres GraphQL. Ustaw CMSSY_API_URL, CMSSY_ACCOUNT_ID (wewnętrzne ID konta), CMSSY_TOKEN i OLX_SELLER_ID (ID z users/me). Korzystaj z menedżera sekretów lub prywatnego pliku .env z prawami 600.
2. Do lokalnego podglądu możesz podać sam OLX_ACCESS_TOKEN. Konektor sprawdzi sprzedawcę przy każdym uruchomieniu, bez zapisu i odświeżania tokenu. Łączenie tego trybu z konfiguracją OAuth jest błędem. Dla OAuth usuń OLX_ACCESS_TOKEN i wykonaj kroki poniżej.
3. Po akceptacji sprawdź sprzedawcę i przypisanie przez `npm run doctor`. Następnie `npm run preview` porówna dwa odczyty katalogu i pokaże do 10 ID z cenami. Przesunięcie pozycji podczas paginacji może zmienić wynik. Przy niezgodności odczytów podgląd zgłasza błąd. Skan jest ograniczony do 20 000 ogłoszeń i 401 stron.
4. Ustaw OLX_SINCE na czas ISO 8601 ze strefą sprzed rozpoczęcia synchronizacji. `npm run orders` pokazuje liczniki statusów z pierwszej strony zmian. Nie wypisuje danych kupujących. Wynik hasMore oznacza, że istnieją kolejne strony. Ten podgląd nie aktualizuje kursora właściwej synchronizacji.

## Logowanie OAuth

Serwer logowania działa lokalnie i wymaga kontrolowanego wejścia HTTPS. Statyczna strona QA nie obsługuje tego serwera. Przed pierwszym rzeczywistym logowaniem podłącz obie ścieżki do jednego procesu albo zarejestruj oddzielną domenę testową w OLX.

1. Skonfiguruj HTTPS na własnym hoście. Przekaż wyłącznie /oauth/start i /oauth/callback do lokalnego 127.0.0.1 na porcie OLX_LOGIN_PORT (domyślnie 4099). Wyłącz cache, logi parametrów zapytań i nagłówków autoryzacji oraz zewnętrzne skrypty dla obu tras. Nie udostępniaj katalogu projektu ani .state.
2. W portalu OLX i OLX_REDIRECT_URI ustaw ten sam publiczny adres HTTPS zakończony /oauth/callback. Ustaw OLX_CLIENT_ID i OLX_CLIENT_SECRET. OLX wymaga zakresu `v2 read write`. Przechowuj token jak klucz z dostępem do zapisu, nawet gdy używasz tylko podglądu. W OLX_VAULT_KEY umieść odrębny losowy klucz 32 bajtów w formacie base64url bez dopełnienia. Zachowaj go poza dziennikiem.
3. Uruchom `npm run login`. Otwórz jednorazowy adres z pliku wskazanego przez proces w tej samej przeglądarce, w której dokończysz zgodę. Link jest ważny 5 minut. W razie przerwania usuń wygasły plik start-url dopiero po upewnieniu się, że proces już nie działa.
4. `npm run disconnect` usuwa lokalny dostęp do wybranej sesji i blokuje spóźnione odpowiedzi. Zachowaj konfigurację instalacji do czasu rozłączenia. Oddzielnie odwołaj zgodę u dostawcy. Po błędzie DNS lub odmowie połączenia można ponowić próbę. Jeśli odświeżanie zakończy się niejednoznacznie (także po HTTP 429), ponownie użyj `npm run login`. Nie przywracaj wcześniejszego tokenu z kopii.

### Migracja sesji OAuth

Zatrzymaj wszystkie procesy korzystające ze starego dziennika. Odwołaj stare uprawnienia w OLX. Zachowaj identyfikatory instalacji i zarejestrowany adres powrotu. Ustaw nowy, prywatny OLX_VAULT_KEY. Zaloguj się od nowa i sprawdź wynik przez `npm run doctor`. Stare pliki `.state/<skrót>/journal.jsonl` nie są importowane ani usuwane automatycznie. Usuń wycofane dane logowania i ich kopie zgodnie z polityką retencji. Zachowaj oddzielne dzienniki operacji.

Lokalne sesje trafiają do `.state/credentials.sqlite`. Chroń katalog prawami 700 i wyklucz go z eksportu stanu. Magazyn rozdziela sesje według workspace’u, integracji, konta Cmssy, sprzedawcy, aplikacji, serwera Cmssy i adresu powrotu. Obsługiwane są wyłącznie `olx-pl` i `PRODUCTION`. Przed zmianą powiązania rozłącz starą sesję. Po zmianie autoryzuj nową. Host używający `createSession` przekazuje własny [magazyn](../credentials/) i dane klienta z menedżera sekretów. Nie przekazuj kluczy do Cmssy ani do przeglądarki.

## Wznawialny podgląd istniejących ofert

`npm run discover` pobiera ogłoszenia z OLX i zapisuje strony podglądu w Cmssy. Wymaga API z `listing.discoveryWork(source: ...)`. Osobne polecenie `preview` nadal służy do krótkiej kontroli bez zapisu podglądu.

1. Wybierz właściwy workspace i konto sprzedaży. Nazwa marketplace to `olx`, a identyfikator sprzedawcy musi odpowiadać wynikowi `users/me`. Ustaw dane dostępowe opisane wyżej. Do samego podglądu integracji i jej kluczowi wystarczy `listings:discover`. Nie zmieniaj przypisania aktywnego konektora.
2. Operator zaczyna skan w Cmssy po wyrażeniu zgody na odczyt. Konektor znajduje tę sesję automatycznie. Jeśli API odrzuci sprawdzenie sprzedawcy, najpierw sprawdź konfigurację konta i wersję API.
3. Potwierdź niezależnie liczbę **aktywnych** ogłoszeń tego sprzedawcy. Ustaw ją raz jako `OLX_EXPECTED_ACTIVE` na czas skanu. Użyj dokładnej liczby, także przy pustym koncie. Jeśli nie możesz jej potwierdzić, wstrzymaj próbę. Sam koniec paginacji nie dowodzi kompletności.
4. Uruchom `npm run discover`. Jedno wywołanie czyta do 20 stron po maksymalnie 50 pozycji. Uruchamiaj pojedynczy proces na instalację. Harmonogram i wznowienie należą do hosta.

| Wynik | Co dalej |
| --- | --- |
| `IDLE` | Brak pracy. Sprawdź zgodę i wybrane konto. |
| `CONTINUE` | Ponów komendę z tym samym katalogiem stanu. |
| `WAITING` | Poczekaj do `retryAt`. Limit 20 000 przesłanych ofert odnawia się co 24 godziny. Oba przebiegi zużywają ten limit. |
| `BLOCKED` | Sprawdź w Cmssy rozbieżności, liczbę ofert, datę ważności i ewentualne ograniczenie dostawcy. |
| `COMPLETE` | Dwa zgodne odczyty. Przejrzyj wyniki i wyjątki przed mapowaniem produktów. |

Po utracie odpowiedzi ponów komendę. Cmssy pamięta ostatnią przyjętą stronę. Lokalny dziennik w `.state/discovery` pozwala wznowić odczyt po stronach z samymi nieaktywnymi ogłoszeniami. Zmiana liczby aktywnych ofert w trakcie skanu wymaga ponownego potwierdzenia liczby i nowej sesji. Przy 50 001 aktywnych ofertach dwa odczyty wymagają co najmniej sześciu okien, czyli pięciu przerw. Jeśli ostatnia oferta wyczerpie limit, na sprawdzenie końca katalogu trzeba poczekać do kolejnego okna. Zaplanuj odpowiednią ważność zgody. Zachowaj katalog stanu również po przekroczeniu limitu OLX. Zapisany termin wznowienia chroni przed ponownym odczytem po utracie odpowiedzi.

Jeśli zadeklarujesz zero aktywnych ogłoszeń i konektor odczyta aktywną ofertę, zatrzyma skan. Zweryfikuj wtedy liczbę i zacznij nowy skan. Po wznowieniu konektor pomija już odczytane strony, więc może nie wykryć późniejszych zmian na tych stronach. Po utracie potwierdzenia pustego przebiegu przy `OLX_EXPECTED_ACTIVE=0` konektor sprawdza w Cmssy, czy ostatnia pusta strona została już przyjęta. Przed potwierdzeniem nie pobiera następnych ogłoszeń. Przy konflikcie zachowaj dziennik i sprawdź, czy inny proces nie obsługuje tego samego konta.

Kolejny skan rozpoczyna operator w Cmssy. Po zakończeniu poprzedniego skanu i przed uruchomieniem nowego ponownie sprawdź liczbę aktywnych ogłoszeń oraz plik SKU. Zmiana liczby lub mapowania w trakcie skanu zatrzymuje synchronizację podglądu. Nowy skan zachowuje termin oczekiwania OLX i dotychczasowe wykorzystanie limitu integracji.

Polecenie przekazuje identyfikatory ofert, kategorię, stan, skrót porównawczy i rozpoznaną stałą cenę PLN. Pomija dane kontaktowe, opisy i zdjęcia. Nie wyprowadza SKU z `external_id` ani zapasu z widoczności. Zatrzymuje się przy nieznanym statusie lub przekroczeniu 250 000 surowych wierszy w przebiegu. Nie tworzy produktów, nie wznawia ogłoszeń ani nie zmienia stanów.

### Opcjonalne dopasowanie ogłoszeń do SKU

Przed pierwszym odczytem przygotuj zatwierdzony eksport powiązań dla jednego sprzedawcy. Użyj jego identyfikatorów ogłoszeń OLX i SKU produktów lub wariantów. Gdy nie masz pewnych powiązań, pozostaw obie opcje puste. Podgląd nadal zadziała. Oferty bez przypisania i bez SKU wymagają wyjaśnienia w planie katalogu.

Zapisz plik TSV w UTF-8 poza repozytorium i ogranicz dostęp do operatora. Pierwszy wiersz zawiera kolejno `v1`, ID workspace’u, ID integracji, `CMSSY_ACCOUNT_ID` i `OLX_SELLER_ID`. Dalej podaj po dwie kolumny. Separatorem jest pojedynczy tabulator. Przykład ze sztucznymi danymi

```tsv
v1	aaaaaaaaaaaaaaaaaaaaaaaa	bbbbbbbbbbbbbbbbbbbbbbbb	111111111111111111111111	42
101	ETUI-01
102	ETUI-01
103	ETUI-02
```

- Dopuszczalne jest wiele ogłoszeń dla jednego SKU. ID ogłoszenia musi być dodatnią liczbą zapisaną bez zer wiodących i wystąpić tylko raz. SKU musi być w NFC, bez skrajnych spacji i znaków sterujących, do 256 jednostek UTF-16. Limit pliku to 32 MiB i 250 000 powiązań.
- Ustaw `OLX_SKU_MAP_FILE` na ścieżkę pliku i `OLX_SKU_MAP_SHA256` na zatwierdzony skrót jego bajtów (64 małe znaki szesnastkowe). Na macOS sprawdzisz go poleceniem `shasum -a 256 "/ścieżka/do/mapy.tsv"`. Sprawdź treść przed zatwierdzeniem. Skrót pozwala wykryć zmianę pliku, poprawność powiązań potwierdza operator.
- Zachowaj dokładnie ten plik, ustawienia i katalog stanu na oba przebiegi. CLI używa `.state` automatycznie. Przy bezpośrednim wywołaniu `discoverAccount` przekaż również katalog stanu jako piąty argument. Po awarii przywróć je razem. Przy zmianie mapy lub utracie dowodu poprzedniego przebiegu rozpocznij nowy skan. Dotyczy to też aktualizacji starszego konektora na granicy przebiegów.
- Do podglądu w Cmssy trafia SKU dla pasujących aktywnych ogłoszeń. Konektor nie wysyła całego pliku. Zapas pozostaje nieznany. Dopasowanie nie upoważnia do sprzedaży ani zmiany ogłoszenia.

**Granica testów.** Transport OLX sprawdziliśmy na danych syntetycznych. Przed pilotażem potwierdź na autoryzowanym koncie sposób liczenia aktywnych ogłoszeń, format statusów, kolejność i dostęp do głębokich stron. Przy braku potwierdzenia nie przejmuj obsługi katalogu.

## Sprawdzenie dostępu przed przejęciem katalogu

Wymaga wersji API Cmssy z `checkCatalogProbe` i `answerCatalogProbe`. Używaj tylko za zgodą sprzedawcy. Testy wykonano na danych syntetycznych.

1. Skonfiguruj oddzielną integrację, która ma przejąć katalog. Użyj wskazanego w panelu klucza z `listings:sync` i tego samego konta OLX. Jeśli skan korzystał z mapy SKU, zachowaj powiązania, wpisz ID nowej integracji w nagłówku kopii TSV i zatwierdź jej nowy skrót. Inne SKU w próbce mogą spowodować trwałą niezgodność tej próby.
2. Skopiuj próbkę JSON z panelu. W katalogu `olx-connector` przekaż ją przez standardowe wejście, np. na macOS `pbpaste | npm run probe`. Wyczyść schowek. Nie zapisuj próbki w repozytorium ani w logach.
3. Dla każdej z maksymalnie 16 ofert konektor sprawdza uprawnienie w Cmssy, tożsamość w OLX i szczegóły ogłoszenia. Wysyła jedną zbiorczą odpowiedź do Cmssy. Nie modyfikuje ogłoszeń ani nie przełącza konta.
4. Po `MATCHED` lub `ALREADY_MATCHED` wróć do panelu. Po utracie odpowiedzi możesz przekazać ponownie tę samą ważną próbkę. Po `MISMATCH` polecenie kończy się kodem 1. Sprawdź różnice i mapę SKU, anuluj przygotowanie i utwórz nowy plan. Wygaśnięcie próbki nie odblokuje odrzuconego planu. Jeśli wygasła próbka bez odpowiedzi, pobierz nową.

## Przejęcie istniejących ogłoszeń - próba offline

### Podgląd zatwierdzonego katalogu bez przepisywania identyfikatorów

Po przejęciu katalogu przez panel uruchom `createPilot` z klientem Cmssy obsługującym `execute`. Potrzebujesz administracyjnego API z polem `listing.approvedCatalogPage`, przypisanego konta, aktualnej deklaracji `READY` oraz `listings:read` i `listings:sync` na integracji i kluczu. Przy instalacji z manifestem przekaż również aktualny `approvalFingerprint` zatwierdzenia obejmującego `READ_LISTINGS`. Przy bezpośrednim kluczu pomiń to pole. W `env` ustaw zatwierdzoną [mapę SKU](#opcjonalne-dopasowanie-ogłoszeń-do-sku) dla nowej integracji.

```js
const preview = await pilot.previewApprovedCatalog({ env, approvalFingerprint });
let result;
do {
  result = await preview.nextPage();
} while (!result.done);
console.log(result.counts);
```

Pilot pobiera cały aktywny zestaw, porównuje ogłoszenia z zatwierdzonymi danymi i ponownie sprawdza strony Cmssy. Wiele ogłoszeń może mieć to samo SKU. Kilka ogłoszeń wskazujących ten sam `listingId`, brak SKU lub zmiana ogłoszenia wymagają przeglądu (`REVIEW`). `NOT_FOUND` oznacza brak w odczycie. Podgląd niczego nie przypisuje.

Pokaż operatorowi `result.items`. Pole `result.rows` zawiera wyłącznie kandydatów `READY`. Po osobnej akceptacji przekaż wybrane wiersze do [przypisania grupy](#przypisanie-grupy-z-możliwością-wznowienia). Zakończ podgląd przed przygotowaniem kolejnego katalogu. Po wycofaniu przypisania lub normalizacji poprzedniego zestawu jego strony przestają być dostępne. W razie błędu nie używaj częściowego wyniku. [Test offline](test/handoff-batch.test.mjs) pokazuje pełny przepływ.

### Pojedyncze powiązanie z własnego źródła

W lokalnym pilocie `createPilot` operator przekazuje zatwierdzony wiersz z aktywnego katalogu. Wiersz zawiera `workspaceId`, `integrationId`, `accountId`, `sellerId`, `assignmentRevision`, `listingId`, `externalOfferId`, `sku` z zatwierdzonej mapy oraz `fingerprint` z `discoveryOffer`. Host odpowiada za pochodzenie wiersza i decyzję operatora. Ta ścieżka przyjmuje dane od hosta. Pilot działa na symulowanym koncie.

1. Wywołaj `await pilot.previewExisting(target)`. Sprawdź propozycję, w tym SKU i ID ogłoszenia. Sam odczyt niczego nie przypisuje.
2. Dla zatwierdzonego wyboru wywołaj `await pilot.attachExisting(target, preview.approval)`. Konektor ponownie sprawdza aktualność przypisania i pobiera ogłoszenie. Przy zgodności zapisuje powiązanie lokalnie bez publikacji. Niezmienione ponowienie zwraca `false`. Konflikt wymaga przeglądu.
3. Zmiany wymagają osobnego polecenia Cmssy na tę ofertę i rewizję przypisania. Przejęcie katalogu nie nadaje uprawnień do importu sprzedaży. Wybierz `listingsOnly: true`, gdy sprzedaż prowadzi inny system. W tym trybie pilot pomija zamówienia, nie potwierdza ich rozliczenia, nie publikuje i pozwala wyłącznie na wyzerowanie ilości. Odrzuca też zmniejszenie do wartości dodatniej. Wspólna obsługa wymaga osobnego przypisania sprzedaży i jej uprawnień. Wyzerowanie ilości w Przesyłkach nie kończy ogłoszenia.

Samo `listings:sync` pozwala odpowiedzieć na próbkę. Do pilota poleceń na izolowanym koncie testowym potrzeba również `listings:schema` i `listings:commands`. Do zmiany treści potrzebujesz także `catalog:content` na połączeniu i kluczu. Ponownie potwierdź powiązanie po zmianie przypisania.

Przed przełączeniem rozlicz wszystkie niepewne zapisy. Odczytaj decyzje operatora przez `pilot.connector.refreshDecision(commandId)` jeszcze na bieżącym przypisaniu. Po zmianie stare polecenie staje się niedostępne. Jeśli do zmiany doszło w czasie awarii, zachowaj dziennik i ręcznie porównaj ofertę z historią w panelu. Nie ponawiaj zapisu. Nierozliczona oferta pozostaje zablokowana do wyjaśnienia. Spóźniona sprzedaż z poprzedniego przypisania wymaga sprawdzenia mapowania i zatrzymuje automatyczne zmiany do czasu rozliczenia. Po sprawdzeniu SKU i wersji zamówienia wywołaj `pilot.retryOrder(id, { updatedAt, snapshot, approvals: { [advertId]: approval } })` z wartością `snapshot` ze sprawdzonego wpisu `order:<id>` i zatwierdzonymi identyfikatorami powiązań dla każdej starszej oferty. Zgoda dotyczy tylko tej wersji zamówienia. Import nadal wymaga uprawnień sprzedaży. Ponowny odczyt przed wysyłką nie gwarantuje atomowości zmian u dostawcy.

Przykład z transportem offline znajdziesz w [teście przejęcia](test/handoff.test.mjs).

### Podgląd powiązań dla dużego katalogu

Zamiast wywoływać `previewExisting` osobno dla każdego wiersza, przekaż tablicę zatwierdzonych mapowań z jednej rewizji przypisania. W jednej tablicy każdy identyfikator ogłoszenia i każda oferta Cmssy mogą wystąpić tylko raz. Przy podziale na grupy host pilnuje spójności aktualnej mapy. Dziennik zachowuje też historyczne powiązania dla opóźnionych zamówień. Przy kilku rozproszonych pozycjach tańszy może być podgląd pojedynczy.

```js
const scan = await pilot.previewExistingBatch(targets);
let result;
do {
  result = await scan.nextPage();
  console.log(result.checked, result.total);
} while (!result.done);
console.log(result.counts);
```

- Konektor czyta po 50 ogłoszeń do znalezienia wszystkich wybranych lub końca listy. Limit wynosi 250 000 odczytanych wierszy. Każda strona potwierdza sprzedawcę i przypisanie. Po `OlxRateLimit` odczekaj zgodnie z `retryAfter` lub zastosuj narastające opóźnienie z limitem prób i ponów tę samą stronę. Po restarcie zacznij podgląd od początku.
- Dopiero końcowy wynik zawiera `items` w kolejności wejściowej. Sprawdź `externalOfferId`, `listingId` i `sku`. Odłóż `REVIEW` (np. zmiana danych lub konflikt) i `NOT_FOUND` (brak w odczycie). Pomiń `ALREADY_ATTACHED`. Do przypisania wybierz tylko zaakceptowane przez operatora pozycje `READY`.
- Podgląd niczego nie przypisuje. Lista OLX może się różnić od szczegółów ogłoszenia. Każde przypisanie sprawdza aktualny szczegół, więc przy rozbieżności wróć do pojedynczego podglądu. Brak w odczycie nie oznacza usunięcia ogłoszenia.

### Przypisanie grupy z możliwością wznowienia

Po zatwierdzeniu grupy host zapisuje w chronionym magazynie pracy **jeden** identyfikator partii (32 małe znaki szesnastkowe) oraz uporządkowaną listę wybranych mapowań i potwierdzeń. Przekazuj wyłącznie pola mapowania opisane powyżej. Nie zapisuj konfiguracji połączenia, kluczy ani odpowiedzi OLX. Tak przygotujesz wejście w pilocie lokalnym.

```js
// acceptedIds zawiera wyłącznie ID z decyzji operatora dla tego podglądu.
const byId = new Map(targets.map(target => [target.externalOfferId, target]));
const input = {
  batchId: crypto.randomUUID().replaceAll("-", ""),
  rows: result.items
    .filter(item => item.code === "READY" && acceptedIds.has(item.externalOfferId))
    .map(item => ({ target: byId.get(item.externalOfferId), approval: item.approval })),
};
```

Jeśli lista jest pusta, zakończ bez uruchamiania partii. Górna granica to 250 000 wierszy. Dopasuj rozmiar do pamięci procesu, ponieważ plan i wyniki pozostają w pamięci. Przy ograniczonych zasobach podziel zatwierdzony wybór na mniejsze grupy z osobnymi identyfikatorami, zachowując decyzję operatora. Po zapisaniu wejścia host wywołuje poniższy kod. Po restarcie odtwarza to samo wejście i otwiera ten sam dziennik.

```js
const job = await pilot.attachExistingBatch(input);
let progress;
do {
  // Tu host może odczekać do następnego okna limitu lub wstrzymać zadanie.
  progress = await job.next();
  console.log(progress.checked, progress.total);
} while (!progress.done);
console.log(progress.counts);
```

- Jedno wywołanie `next()` sprawdza najwyżej jedną nową pozycję lub odtwarza do 50 wyników z dziennika. Zadanie oddaje kolejkę między krokami. Każde nowe powiązanie wymaga zgodności szczegółu z podglądem oraz kontroli przypisania i sprzedawcy. Nie publikuje, nie edytuje ogłoszeń i nie zmienia ról w Cmssy.
- Końcowe `items` i `counts` opisują przebieg. `ATTACHED` oznacza nowy zapis lokalny, `ALREADY_ATTACHED` potwierdzenie istniejącego, `RECORDED` odtworzenie zapisu tej partii bez ponownego pobrania szczegółu. Nie traktuj potwierdzenia historycznego jako aktualnego stanu oferty.
- `REVIEW` obejmuje m.in. niezgodną wersję, brak ogłoszenia (404 szczegółu) i konflikt powiązania. Odłóż wyjątki do ponownego podglądu. Powtórzenie partii nie zatwierdzi ich automatycznie. Po nowej decyzji użyj nowego identyfikatora. Zmiana składu, kolejności lub zgód pod starym identyfikatorem zostanie odrzucona.
- Prowadź partię z jednego uchwytu. Równoczesne wywołania tego samego kroku współdzielą wynik. Równoległy krok z drugiego uchwytu tej partii zostanie odrzucony. Po 429 odczekaj jak przy podglądzie i ponów przerwany krok. Utrata uprawnień, zmiana sprzedawcy lub awaria dziennika zatrzymuje pracę. Po błędzie zapisu zamknij dziennik. Usuń przyczynę awarii i otwórz go ponownie przed wznowieniem. Odczyt odtworzy całe wpisy, a otwarcie do zapisu usunie niepełną końcówkę. Nie kopiuj dziennika do innego konta ani nie uruchamiaj drugiego procesu na tym samym katalogu. Zobacz [testy wznowienia](test/handoff-batch.test.mjs).

### Podgląd Przesyłek dla grupy przejętych ogłoszeń

W pilocie wybierz raz przewoźników i rozmiar dla grupy. Host przekazuje powiązania zatwierdzone przez `attachExisting` i pomiary zapakowanego towaru. Przykład używa jednej pozycji i sztucznego identyfikatora paczki.

```js
const preview = await pilot.previewDelivery({
  assignmentRevision: target.assignmentRevision,
  packageIds: ["small"],
  priceUnit: "grosz",
  parcels: [{
    externalOfferId: target.externalOfferId,
    approval: approvedRow.approval, // wartość użyta do attachExisting
    weight: 400,
    dimension: { x: 50, y: 400, z: 200 },
  }],
});
let result;
do {
  result = await preview.nextPage();
  console.log(result.checked, result.total);
} while (!result.done);
console.log(result.counts);
```

- Identyfikatory opcji pochodzą z [ustawień dostawy OLX](https://developer.olx.pl/api/doc?_locale=en) (`GET delivery/settings`, pola `shipping[].parcel_options[].id`). Wybierz opcje o jednakowej etykiecie rozmiaru. Podaj masę i trzy wymiary w jednostkach i osiach dostawcy. Pilot przyjmuje granice PLN w groszach włącznie. Przed zastosowaniem potwierdź jednostki i dostępność na koncie.
- Jedna grupa może obejmować do 250 000 ogłoszeń. Konektor czyta katalog po 50 wierszy, łącznie z ogłoszeniami spoza grupy. Obowiązuje limit 250 000 odczytanych wierszy. Każda strona sprawdza sprzedawcę i przypisanie. Host może wstrzymać pobieranie między stronami. Po `OlxRateLimit` odczekaj zgodnie z `retryAfter` (sekundy lub data HTTP). Jeśli go brakuje, zastosuj narastające opóźnienie z limitem prób. Przy błędzie startu ponów `previewDelivery`. Przy błędzie strony ponów `nextPage()` na tym samym obiekcie. Równoczesne wywołania tej metody współdzielą jedno żądanie. Po innym błędzie lub restarcie zacznij podgląd od początku.
- Wynik końcowy zawiera pozycje w kolejności wejściowej, liczniki i nieznany koszt (`costMinor: null`). Licznik `checked` obejmuje odnalezione ogłoszenia. `MATCH` wymaga jawnego `delivery_change_allowed: true` i oznacza zgodność kategorii, ceny i pomiarów ze wszystkimi wybranymi opcjami. `ALREADY_ENABLED` obejmuje też włączone Przesyłki z ilością zero. `CHANGE_BLOCKED` oznacza odmowę zmiany przez OLX. Brak jednoznacznego sygnału, nieznany status lub różnica względem zatwierdzonego skrótu treści prowadzi do `REVIEW`. Skrót zachowuje kolejność kluczy w zagnieżdżonych danych, tak samo jak przy przejęciu. `NOT_FOUND` wymaga sprawdzenia zakresu i kolejności stron. Podgląd odzwierciedla moment odczytu każdej strony. Nie gwarantuje spójnej migawki, dostępnego zapasu, zgody na zapis ani bezpłatnej usługi. Nie włącza Przesyłek.
- [Przykłady z symulatorem OLX](test/delivery.test.mjs) obejmują zmianę sprzedawcy, przypisania, warunków oraz ponowienie po ograniczeniu tempa.

### Wstrzymanie i wznowienie tej samej oferty w pilocie offline

Uruchom `node --test test/visibility.test.mjs`. [Przykład](src/fixture.mjs) używa symulowanego transportu i przypisanej oferty. Każda zmiana wymaga osobnego polecenia Cmssy. Sam odczyt stanu nie uruchamia publikacji. `END` kończy powiązanie. `PAUSE` je zachowuje. Zakończenie już wstrzymanego, niezmienionego ogłoszenia zamyka powiązanie w Cmssy bez kolejnego zapisu w OLX.

- Opcjonalny synchroniczny `visibilityEvidence` w `createPilot` dostaje dane komendy, ID ogłoszenia i SKU. Tylko pełny pilot z uzgodnioną sprzedażą dopuszcza tę ścieżkę. Bez tej funkcji lub z `listingsOnly` pilot nie deklaruje `PAUSE` ani `RESUME`.
- Host musi powiązać decyzję z konkretną komendą i ofertą. Potwierdza regułę (`reason: "rule"`), koszt (`costMinor: 0`), źródło (`source`), jego liczbową rewizję (`sourceRevision`), czas odczytu (`observedAt` w ms, do 60 s wstecz) oraz `availableUnits` zgodne ze stanem magazynu. Wstrzymanie wymaga zera i `consecutiveZero` co najmniej 2.
- Wznowienie wymaga potwierdzonego wstrzymania przez tę regułę, niezmienionego ogłoszenia, ważnego `valid_to` i późniejszego dodatniego odczytu z nowszą rewizją tego samego źródła. Przy Przesyłkach ilość musi być dodatnia i pokryta zapasem. Aktywacja nie uzupełnia wyzerowanej ilości.
- Pilot wysyła [komendę OLX](https://developer.olx.pl/api/doc) do tego samego ID. Wymaga odpowiedzi 204 i potwierdzenia stanu odczytem. Utrata odpowiedzi na wstrzymanie lub wznowienie zatrzymuje operację do wyjaśnienia. Znane statusy wymagające weryfikacji, np. `outdated`, trafiają w dzienniku do `REVIEW` z przyczyną. Nie zatrzymują strumienia obserwacji innych ogłoszeń. Samo `removed_by_user` nie uprawnia do wznowienia.

Symulator zwiększa `revision` przy każdym zapisie. Wymaga też `conditionalTransport`, który porównuje ogłoszenie z zatwierdzonym stanem w chwili zapisu. To założenia testowe. Przed aktywacją produkcyjną trzeba potwierdzić mechanizm wykrywania cudzych zmian, koszt i uprawnienia na koncie. Polecenia CLI nadal nie zapisują ogłoszeń w OLX.

### Symulacja operacji masowych

Uruchom `npm run test:adoption` w katalogu `olx-connector`. Nie potrzebujesz konta ani klucza. Test tworzy w pamięci 20 500 przykładowych ogłoszeń, łączy je po parze sprzedawca i ID ogłoszenia oraz sprawdza, czy ich liczba pozostaje stała. Odrzuca obce i zduplikowane ID. Dopasowanie produktu wymaga odrębnej, potwierdzonej mapy. Ten test nie zwiększa limitu `preview`.

[Symulator](src/adoption.mjs) przygotowuje plan jednej operacji na całym wyborze. Przed zatwierdzeniem pokaż liczbę zmian, wyjątki, koszt i przekroczone limity. Zatwierdzenie dotyczy dokładnie tej wersji planu. W czasie pracy pokazuj liczniki `done`, `skipped`, `review` i `pending`. Wznawiaj z ostatniego zapisanego stanu. Funkcja `onCheckpoint` musi utrwalić aktualną wersję przed powrotem. W teście nie ma trwałej bazy ani mechanizmu naliczania opłat.

| Operacja | Co sprawdza próba | Co trzeba potwierdzić przed uruchomieniem |
| --- | --- | --- |
| Cena i treść | Osobne operacje, zmiana tylko wybranych pól. Nieznany status zatrzymuje zmianę. | Pełny dokument aktualizacji OLX, obowiązkowe pola i zachowanie innych zmian sprzedawcy. Nie zakładaj warunkowego zapisu po numerze wersji. |
| Wycofanie | Dwa kolejne świeże odczyty zera. Oddzielny odczyt widoczności po wycofaniu. | Dezaktywacja aktywnego ogłoszenia i odczyt jego statusu. Samo wyzerowanie ilości Przesyłek nie potwierdza wycofania. |
| Wznowienie | Tylko własne, potwierdzone wycofanie regułą, nowszy dodatni stan z tego samego źródła i zerowy koszt. | Przyczyna wyłączenia, uprawnienie do aktywacji i bieżąca dostępność pakietu. Surowe `removed_by_user` nie identyfikuje autora zmiany. |
| Przesyłki OLX | Zgoda konta, kategoria, cena, gabaryty, świeży zapas i znany koszt. | Ustawienia dostawy, przewoźnik, możliwość zmiany dostawy na konkretnym ogłoszeniu i ponowna wycena. |
| Zakończenie | Osobna decyzja operatora. Brak automatycznego wznowienia. | Sprawdź dozwolone komendy dla bieżącego statusu. Nie zastępuj zakończenia trwałym usunięciem. |

W symulatorze można kontrolować wersję i potwierdzenia. W prawdziwym adapterze brak pewnego wyniku wymaga odczytu i wyjaśnienia przed kolejną próbą. Po cofnięciu uprawnień przerwij pracę. Nie rozsyłaj tysięcy żądań naraz. [OLX podaje limit](https://developer.olx.pl/docs/faq) 4500 żądań na IP w 5 minut i 30 minut blokady po przekroczeniu. Współdziel budżet pomiędzy kontami. Sam kod 403 nie rozstrzyga przyczyny.

Przed podłączeniem sprzedawcy porównaj [operacje na ogłoszeniach i dostawie](https://developer.olx.pl/api/doc) oraz [synchronizację statusów](https://developer.olx.pl/docs/status-synchronization) z uprawnieniami zatwierdzonej aplikacji. Masowa akcja w panelu oznacza serię operacji. Ta próba nie potwierdza dostępności zapisów w OLX.

## Granice pilota

- Wzorzec uruchomienia znajduje się w [fixture.mjs](src/fixture.mjs). Profil testowy, kategoria, słownik atrybutów, stawka VAT i warunki przyjęcia zamówień są danymi syntetycznymi. Przed podłączeniem sprzedawcy pobierz wymagania dla jego kategorii. Potwierdź dane kontaktowe, lokalizację, obowiązki GPSR, dostępność Przesyłek i pakiety. Nie publikuj testowych ogłoszeń na koncie klienta.
- [Pilot](src/pilot.mjs) przetwarza zmiany zamówień, następnie zmiany ogłoszeń i polecenia z Cmssy. Dziennik rozdziela oba kursory. Zapisuje je po obsłużeniu strony. Problemy transportowe zatrzymują postęp. Nieznany status, wstrzymana wypłata, brak mapowania i niewyjaśnione kwoty trafiają do REVIEW. Po wyjaśnieniu użyj retryOrder(id) i ponownie odczytaj zmiany. Sprawdź powiązanie oferty z SKU przed importem. Numer external_id nie jest SKU.
- **Zamówienia** dotyczą Przesyłek OLX. Symulator zakłada cenę jednostkową w groszach i stan ACCEPTED. Potwierdź te założenia na odpowiedzi OLX przed włączeniem importu. Różnicy między sumą pozycji a płatnością nie przypisujemy do dostawy. Dane faktury i śledzenia nie trafiają do dziennika. Po ręcznym rozliczeniu trwałego CANCELLED wywołaj `acknowledgeCancellation(id, updatedAt)` dla sprawdzonej wersji zamówienia. Konektor ponownie sprawdzi status i datę w OLX. Anulowanie nie wywołuje automatycznego zwrotu pieniędzy ani przywrócenia zapasu. Brak automatycznej akceptacji zamówień i pobierania etykiet. Sprzedaż przez wiadomość lub odbiór osobisty wymaga oddzielnej rejestracji.
- **Oferty** mają jawny identyfikator zewnętrzny. Po utracie odpowiedzi POST konektor szuka dokładnie jednego dopasowania i potwierdza dane przez ponowny odczyt. Brak jednoznacznego wyniku wymaga decyzji operatora. Sprawdź format odpowiedzi po moderacji, pola automatycznie zmieniane przez OLX i status po dezaktywacji. PUT nie gwarantuje atomowej ochrony przed równoczesną edycją na OLX.
- **Stany i ceny** zmieniają się w odpowiedzi na polecenia Cmssy. Cena musi być stała i wyrażona w PLN. Liczby sztuk dotyczą tylko Przesyłek OLX. Na starcie wymagamy 1-1000, przy zmianie 0-1000. Zero nie kończy ogłoszenia. Potwierdź odczyt quantity z API. Zwiększenie wymaga dodatkowego zatwierdzenia. Limit świeżości odczytu zamówień wynosi minutę. Opóźniony strumień OLX może nie zawierać najnowszej sprzedaży. W pilocie funkcja `available(sku)` odczytuje stan synchronicznie przed wysłaniem zmiany. Przed włączeniem rzeczywistych zapisów potrzebna jest rezerwacja lub kontrola wersji zapasu po stronie źródła, potwierdzenie rozliczenia sprzedaży i test współbieżności.
