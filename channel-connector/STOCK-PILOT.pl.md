# Czy marketplace pokazuje cały dostępny zapas?

[English](./STOCK-PILOT.md)

W katalogu `channel-connector` uruchom `npm run stock:pilot` w Node 22.12+.
Próba korzysta z danych wygenerowanych lokalnie. Nie wymaga konta, tokenu
ani pliku wejściowego. Nie zapisuje niczego w kanałach sprzedaży.
Wynik nie upoważnia do przełączenia systemu.

## Jakich dowodów potrzebujesz

1. Wybierz jeden workspace. Ustal stan początkowy przez niezależny spis
   według SKU i wariantu. W przykładzie każda policzona sztuka nadaje się
   do sprzedaży. W magazynie osobno rozlicz rezerwacje, uszkodzenia i inne
   blokady. Sky-Shop jest pośrednikiem do zastąpienia. Allegro to kandydat
   na źródło stanów.
2. Przypisz ofertę do produktu według konta sprzedawcy, platformy i ID oferty.
   Samo ID oferty nie identyfikuje SKU. Wydziel pulę dla każdej oferty.
   Suma pul nie może przekraczać stanu początkowego.
3. Odtwórz wszystkie ruchy od stanu początkowego do ustalonego punktu kontroli.
   Kolejność wyznaczają pozycje w dzienniku symulacji. Po przerwie pobierz
   pełny zakres z brakującymi zdarzeniami. Powtórzenie pozycji sprzedaży lub
   przyjęcia zwrotu zmienia stan tylko raz. ID dokumentu zwrotu jest
   unikalne w obrębie sprzedawcy i rodzaju dokumentu i wskazuje jedną
   pozycję sprzedaży. Użycie go przy innej sprzedaży zatrzymuje próbę.
   Zwroty towaru i zwroty pieniędzy mają osobne limity równe sprzedanej
   ilości pozycji. Zwrot pieniędzy nie zwiększa
   zapasu. Towar przyjęty z powrotem trafia do rezerwy bez automatycznego
   zwiększania stanu oferty.
4. Porównaj dwa pełne odczyty ofert z niezależnym spisem końcowym dla tego
   samego punktu kontroli. Jeżeli odczyty się różnią, rozlicz zdarzenia
   pomiędzy nimi i powtórz porównanie. Odczyt stanu nie odejmuje sprzedanych
   sztuk drugi raz. Dopuszczalna niewyjaśniona różnica wynosi zero sztuk.
5. Raport pokazuje górną granicę każdej puli. Nie przenosi towaru między
   pulami. Jeśli spis się nie zgadza lub oferta przekracza przydział,
   wstrzymaj operacje i wyjaśnij różnicę. Zero w raporcie nie zamyka
   prawdziwego ogłoszenia. Niepełne lub niespójne dowody zatrzymują próbę.

Jeżeli na sprawdzanym koncie jest wiele ofert danego wariantu, sprawdź je
ręcznie nawet przy zgodnych liczbach. Jednorazowa zgodność nie dowodzi
atomowej rezerwacji ani stałego odwzorowania zapasu. Bez dowodu rezerwacji
utrzymuj oddzielne pule. Ostatnia sztuka może należeć najwyżej do jednej.
Zobacz [dowód wycofania](./WITHDRAWAL.pl.md).

## Przed odczytem rzeczywistego konta

Uzyskaj osobną wyraźną zgodę na próbę tylko do odczytu i zakres danych.
Sprawdź sprzedawcę, przypisania, niezależne spisy i kompletną historię
ruchów ze wszystkich kanałów. Ustal, jak każde źródło potwierdza punkt
kontroli i jak wykryjesz luki oraz opóźnione zapisy. Bez potwierdzenia
kompletności źródło pozostaje niezweryfikowane. Powtórz próbę po sprzedaży,
częściowym zwrocie i przerwie. Zapis i zmiana źródła wymagają osobnej zgody.

## Jak odczytać wynik

- Czarne etui ma dwie oferty na badanym koncie. Sprzedano trzy sztuki,
  wróciła jedna. Zostało sześć, w tym jedna w rezerwie. `AMBIGUOUS` oznacza,
  że operator musi ustalić, która oferta odwzorowuje zapas.
- Białe etui ma wynik `MATCH`. Ostatnia sztuka należy tylko do jednej oferty.
- Czerwone etui ma wynik `DIFFERENT`. Podczas awarii umknęła sprzedaż
  dwóch sztuk. Po odtworzeniu historii została jedna w sklepie i zero
  w ofercie marketplace.
- `MISSING` oznacza brak oferty wariantu na badanym koncie. `poolConflict`
  osobno sygnalizuje rozbieżności spisu, księgi i limitów pul. Niższy odczyt
  sam nie zwalnia sztuk do przeniesienia. `reserve` podaje liczbę sztuk
  bez przydziału w księdze. Nie stanowi zgody na sprzedaż.

Dziennik symulacji mieści się w pamięci. Przykład nie sprawdza skali
rzeczywistego katalogu, trwałości między wdrożeniami ani gwarancji API.
