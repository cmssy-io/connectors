# Kontrakt dowodu wycofania v1

Zanim Cmssy przeniesie sztuki z jednej oferty do drugiej, musi wiedzieć, że stara oferta już ich nie sprzeda. Ten kontrakt określa jedyny dowód, który zwalnia taki przydział. Wersja angielska: [WITHDRAWAL.md](./WITHDRAWAL.md).

Wersja 1 jest zamrożona i wersjonowana niezależnie od rdzenia Cmssy. Działa offline: rekordy w tym repozytorium są syntetyczne i niczego nie dowodzą o prawdziwym marketplace'ie. Transfer na żywo jest niedozwolony. Instalacja `PRODUCTION` zawsze kończy się wynikiem `UNKNOWN`.

## Kto zaświadcza

- Adapter nigdy nie zaświadcza o własnym zapisie. Klucz konektora nie może przesłać, wybrać ani podnieść dowodu.
- Weryfikator działa na serwerze, poza adapterem. Każdy fakt pochodzi z sześciu funkcji odczytu dostarczonych przez serwer. Nic w tym pakiecie nie otwiera API ani nie wywołuje dostawcy.
- Źródło daje dowód: wystawiony przez siebie kwit albo niezależny odczyt zwrotny. Weryfikator wiąże go z kontem, środowiskiem i przydziałem, bo źródło tych pojęć nie zna.

## Trzy stany

| Status | Znaczenie | Przydział |
| --- | --- | --- |
| `CONFIRMED` | Każdy zaufany rekord istnieje i zgadza się z dokładnym celem | Serwer może go zwolnić po własnych sprawdzeniach |
| `UNKNOWN` | Czegoś brakuje, coś jest niedostępne, otwarte albo spóźnione. Kolejna próba może dać inny wynik | Wstrzymany |
| `REJECTED` | Zaufany rekord przeczy temu celowi. Ostateczne dla tego celu | Wstrzymany |

Zerowa ilość, pusta odpowiedź, upływ czasu i utrata dzierżawy to zawsze `UNKNOWN`. Żadne z nich nie jest sukcesem. `CONFIRMED` istnieje tylko jako obiekt utworzony przez weryfikator: `confirmedEvidence(result)` zwraca `null` dla każdej kopii i podróbki.

## Klasy gwarancji

Serwer przekazuje klasę z zatwierdzonej instalacji jako `scope.guarantee`. Nie pochodzi ona z zadania, ładunku ani adaptera.

| `guarantee` | Kto | Wynik |
| --- | --- | --- |
| brak | Istniejący klient key-only. Działa dalej bez zmian | `UNKNOWN` `KEY_ONLY_CLIENT`, żaden odczyt się nie wykonuje |
| `NONE` | Dostawca nie wystawia kwitu i nie daje niezależnego odczytu zwrotnego | `UNKNOWN` `NO_RECEIPT_SUPPORT`, żaden odczyt się nie wykonuje |
| `SOURCE_RECEIPT` | Źródło wystawia kwit zapisu | Weryfikowany |
| `READBACK` | Serwer niezależnie odczytuje zapis | Weryfikowany |

Bez gwarancji nie ma automatycznego transferu. Zadeklarowana klasa to twierdzenie, nie dowód: kwit musi nieść tę samą klasę, inaczej wynik to `REJECTED`.

## Co jest wiązane

| Wymiar | Pola celu i zakresu |
| --- | --- |
| Operacja | `commandId`, `request` |
| Wersja | `revision`, `listingRevision`, `currentListingRevision`, `assignmentRevision`, `salesRevision`, `stockRevision`, `sourceVersion`, `appliedVersion`, `observedVersion`, `expectedQuantity` |
| Źródło | `scope.marketplace`, `namespace`, `externalOfferId` |
| Konto | `workspaceId`, `accountId`, `integrationId`, `salesIntegrationId`, `scope.sellerId` |
| Środowisko | `scope.environment` |
| Przydział | `planId`, `epoch`, `bindingId`, `listingId` |

Cel to obiekt `Withdrawal` serwera w postaci JSON, 22 pola i nic więcej. `targetHash` to kanoniczny SHA-256 serwera (klucze posortowane). Każde pole powtarza też co najmniej jeden zaufany rekord, więc rekordy innego celu nigdy nie potwierdzą tego.

## Zaufane odczyty

Każdy odczyt dostaje `(target, { signal })` i zwraca jeden zwykły rekord z dokładnie wymienionymi polami. Dodatkowe pole, brak pola, `null` albo błąd to `UNKNOWN`. Tak samo każdy z tych przypadków:

- ID albo wersja, które są puste lub zawierają biały znak albo znak sterujący. `"receipt-1 "` to nie `"receipt-1"`.
- Czas zapisany inaczej niż dokładnie `YYYY-MM-DDTHH:mm:ss.sssZ` albo taki, który nie wskazuje prawdziwej chwili. `2026-11-31` i godzina `24` są odrzucane, a nie przesuwane na następny dzień.
- Lista z dziurą albo dłuższa niż 20 000 pozycji.

| Odczyt | Rekord | Warunek |
| --- | --- | --- |
| `allocation` | `workspaceId planId revision epoch accountId listingId bindingId assignmentRevision salesIntegrationId salesRevision currentListingRevision request stage` | Wszystko równe celowi. `stage` to `WAIT_PROOF` |
| `command` | `commandId operation status workspaceId accountId listingId bindingId integrationId assignmentRevision listingRevision request epoch stockRevision sourceVersion quantity expectedQuantity stockConflict claimedAt` | Dopasowane polecenie: `UPDATE_STOCK` na 0, bez konfliktu stanu, `SUCCEEDED`. Utrata dzierżawy zostawia je w `UNKNOWN` |
| `olderWrites` | `accountId listingId bindingId before complete writes[{ commandId status }]` | Każdy wcześniejszy zapis oferty, `complete: true`, każdy `SUCCEEDED` albo `REJECTED` |
| `receipt` | `receiptId guarantee commandId marketplace environment sellerId namespace externalOfferId quantity observedQuantity previousVersion appliedVersion observedVersion noChange appliedAt readAt` | To samo polecenie, źródło, sprzedawca, środowisko i klasa. Ilość 0 zapisana i odczytana. Trzy wersje równe wersjom celu |
| `sourceCut` | `cutId closed marketplace environment sellerId namespace externalOfferId version quantity cutoff salesThrough saleIds[]` | `closed: true`, ilość 0 w `observedVersion`, wszystkie sprzedaże oferty do `cutoff` |
| `saleReceipts` | `[{ saleId receiptId accountId listingId bindingId soldAt }]`, wywołanie z `{ saleIds }` | Jeden dowód odbioru na każde ID sprzedaży z cięcia, dla tej oferty i tego powiązania. Każda sprzedaż ma własne `receiptId`: dwie sprzedaże na jednym dowodzie to `REJECTED`. Porównanie per rekord, nigdy po liczbie |

Wersja, która się nie zmieniła (`sourceVersion` równe `appliedVersion`), liczy się tylko jako poświadczony zapis z zera na zero: `expectedQuantity` 0 i `noChange: true`.

Wersja sprzed zapisu może wskazywać zero tylko wtedy, gdy już wcześniej oczekiwana ilość wynosiła zero. Identyfikatory sprzedaży wymagają postaci NFC i maksymalnie 128 jednostek kodowych UTF-16. Nieprawidłowy identyfikator wstrzymuje zwolnienie sztuk.

Kolejność w czasie: `claimedAt ≤ appliedAt ≤ readAt ≤ teraz`, `appliedAt ≤ cutoff ≤ salesThrough ≤ teraz`, każde `soldAt ≤ cutoff`. Kwit, który dotarł po cięciu, zostawia cięcie otwarte. `readAt` albo `salesThrough` po zegarze weryfikatora to `UNKNOWN`. Tak samo `cutoff` starszy niż 15 minut: świeża sprzedaż nie odnawia starego cięcia.

Cała weryfikacja ma najwyżej 5 sekund, liczonych zegarem monotonicznym. Termin jest sprawdzany przed każdym odczytem, po nadejściu odpowiedzi i przy wydaniu werdyktu, więc odczyt blokujący wątek go nie ominie. Odpowiedź, która przychodzi razem z terminem, jest spóźniona, cokolwiek zawiera. Po terminie albo po anulowaniu przez wywołującego nic nie jest `CONFIRMED`.

## Dowód

```json
{
  "targetHash": "564eb6f346373f502bd7f5e7ac41c0870d02c7de8ae6e45fe43ea6ef8082b452",
  "receiptId": "receipt-1",
  "evidenceId": "wev1:b45927287ed96c977fe74432f319a9d7f74f7dd39acc418c8405136d70f50f1a",
  "olderWrites": "DRAINED",
  "exposure": "WITHDRAWN",
  "cutoff": "2026-12-28T10:00:10.000Z",
  "salesThrough": "2026-12-28T10:05:00.000Z"
}
```

`cutoff` i `salesThrough` to obiekty `Date`. `noChange: true` pojawia się tylko przy zapisie z zera na zero. `evidenceId` to skrót z hasha celu, środowiska, marketplace'u, sprzedawcy, klasy, kwitu, cięcia, zakończonych zapisów i każdego dowodu odbioru sprzedaży. Dowód jest konieczny, ale niewystarczający: przed zatwierdzeniem serwer nadal porównuje hash, własny czas przejęcia, ostatni odczyt stanu i rewizję planu.

## Użycie na serwerze

```js
import { createWithdrawalVerifier } from "./src/index.mjs";

const verifier = createWithdrawalVerifier({
  scope: { environment: "SANDBOX", marketplace, sellerId, guarantee }, // ustala serwer
  reads: { allocation, command, olderWrites, receipt, sourceCut, saleReceipts },
});
const evidence = await verifier.verify(target, signal); // dowód albo null
```

`verify` nigdy nie rzuca błędu i zwraca `null` dla `UNKNOWN` i `REJECTED`. Serwer albo klient starszy niż ten kontrakt nie odczyta więc sukcesu. Powód poznasz przez `verifyWithdrawal({ target, scope, reads, now, signal, timeoutMs })` i pola `status` oraz `reason`.

## Powody

| Status | Powody |
| --- | --- |
| `UNKNOWN` | `KEY_ONLY_CLIENT` `NO_RECEIPT_SUPPORT` `LIVE_DISABLED` `READS_MISSING` `TIMEOUT` `ALLOCATION_UNAVAILABLE` `ALLOCATION_NOT_HELD` `COMMAND_UNAVAILABLE` `COMMAND_NOT_SETTLED` `OLDER_WRITES_UNAVAILABLE` `OLDER_WRITES_OPEN` `RECEIPT_UNAVAILABLE` `CUT_UNAVAILABLE` `CUT_OPEN` `CLOCK_UNTRUSTED` `EVIDENCE_LATE` `SALE_RECEIPTS_UNAVAILABLE` `SALE_RECEIPT_MISSING` |
| `REJECTED` | `TARGET_INVALID` `SCOPE_INVALID` `ALLOCATION_MISMATCH` `COMMAND_MISMATCH` `OLDER_WRITES_MISMATCH` `RECEIPT_MISMATCH` `CUT_MISMATCH` `SALE_RECEIPT_MISMATCH` |

Z `UNKNOWN` wychodzi się przez późniejszą weryfikację z kompletem rekordów albo przez audytowaną rekoncyliację operatora w Cmssy. Ponowienie przez adapter nigdy nie podnosi wyniku.

## Testy zgodności

```sh
cd channel-connector
npm run withdrawal                              # wypisuje każdy przypadek i jego wynik
node --test conformance/withdrawal.test.mjs     # 6 przypadków pozytywnych i 77 negatywnych
npm run withdrawal:mutants                      # usuwa po jednym zabezpieczeniu w kopii; każde musi dać czerwony test
WITHDRAWAL_VERIFIER=./my-verifier.mjs node --test conformance/withdrawal.test.mjs
```

Node.js 22.12+, bez zależności, sieci i poświadczeń. Inna implementacja eksportuje te same nazwy co `src/withdrawal-evidence.mjs`. Przypadki obejmują adapter-kłamcę, powtórzenie każdego z 22 pól celu, zapis po utracie dzierżawy, spóźniony kwit, klienta key-only, dostawcę bez kwitów, listę z dziurą, dwie sprzedaże na jednym dowodzie, datę, która nie istnieje, i odczyt blokujący wątek dłużej niż termin. `withdrawalWorld()` i `openReads(world)` z `conformance/index.mjs` budują świat dla własnego przypadku.

Zaliczenie pokazuje, jak weryfikator rozstrzyga na symulowanych rekordach. Nie pokazuje, że marketplace wystawia takie kwity. Każdy kwit weryfikuj także w czasie działania.

## Zgodność

- Konektory key-only i własne nie wymagają zmian. Niczego nie deklarują, dostają `UNKNOWN` i nie mają automatycznego transferu.
- Silnik konektora, jego dziennik i polecenia ofert pozostają bez zmian. Kontrakt dodaje tylko eksporty.
- Nowe pole, odczyt albo powód to nowa wersja kontraktu. Przypięte listy w `conformance/withdrawal.mjs` zaświecą się na czerwono jako pierwsze.

## Słownik

| Pojęcie | Znaczenie | Przykład |
| --- | --- | --- |
| Przydział | Sztuki, które plan stanu przyznaje jednej ofercie w jednej epoce puli | `planId plan-1`, `epoch 3`, `bindingId binding-1` |
| Dzierżawa | 300-sekundowe prawo do rozliczenia jednego przejętego polecenia. Nie da się jej przedłużyć | Raport po terminie zostawia polecenie w `UNKNOWN` |
| Dowód odbioru sprzedaży | Rekord serwera, że jedną sprzedaż z marketplace'u zaimportowano i przypisano do oferty | `{ saleId: "sale-1", receiptId: "sale-receipt-1" }` |
| Cięcie źródła | Zamknięte oświadczenie źródła: oferta pokazuje 0, a to są wszystkie jej sprzedaże do `cutoff` | `cutId cut-1`, `saleIds ["sale-1", "sale-2"]` |

## Nierozstrzygnięte tutaj

- Brak daty końca wsparcia key-only.
- Manifest v1 nie ma pola gwarancji. Klasę dostarcza serwer.
- Klucze, rotacja i izolacja najemców dla podpisanego kwitu źródła należą do odczytu `receipt` po stronie serwera.
