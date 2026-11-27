# Homeworlds - komprimierte Regeln

Quelle: `index.html` (deutsche Kurzreferenz), Strategie: `guide.html`, Handout: `assets/homeworlds_handout.pdf`.
Original: Homeworlds von Looney Labs (Icehouse, Looney Pyramids).

## Aufbau
- 36 Pyramiden: 4 Farben (Rot, Gelb, Grün, Blau) x 3 Größen (klein, mittel, groß) x 3 Kopien.
- Alle Steine starten in der gemeinsamen Bank außerhalb des Spiels.
- Aufrecht stehend = Stern (markiert ein Sternensystem). Liegend = Schiff.
- Jedes Schiff liegt in der Nähe des Sterns/der Sterne seines Systems. Schiffe zeigen vom Besitzer weg.

## Ziel
Gewinnen, wenn der Gegner am Ende des Zuges eines der beiden Spieler kein Schiff in seiner Heimatwelt kontrolliert.
Verlieren beide im selben Zug die Kontrolle, ist es unentschieden.

## Zug
Spieler wechseln sich ab.

**Erster Zug:** beliebige drei Steine aus der Bank nehmen, zwei davon als Sterne der Heimatwelt stellen oder stapeln, den dritten daneben als erstes Schiff.

**Alle anderen Züge**, genau eine der Möglichkeiten:
- **Grundaktion:** ein eigenes Schiff mit der Technologie (Farbe) eines Sterns im System befähigen - oder mit der Technologie eines beliebigen eigenen Schiffs im System - und die Aktion dieser Technologie ausführen.
- **Opfer (Sacrifice):** ein eigenes Schiff in die Bank zurückgeben, dann nacheinander einige eigene Schiffe (überall) mit dessen Technologie befähigen; Anzahl = Größe des geopferten Schiffs (klein 1, mittel 2, groß 3). Dasselbe Schiff darf mehrfach befähigt werden.
- **Passen:** keine Aktion.

## Technologien
- **Rot = Erbeuten (Capture):** Kontrolle über ein feindliches Schiff im selben System übernehmen, das nicht größer ist als das befähigte Schiff.
- **Gelb = Bewegen (Move):** eigenes befähigtes Schiff in ein verbundenes System bewegen (verbunden = keine gemeinsame Sterngröße). Alternativ in ein neues System, dabei einen passenden Stein aus der Bank als Stern setzen.
- **Grün = Bauen (Build):** kleinstes Stück in der Farbe des befähigten Schiffs aus der Bank nehmen und als eigenes Schiff ins System legen.
- **Blau = Handeln (Trade):** befähigtes Schiff gegen ein beliebiges Stück gleicher Größe aus der Bank tauschen.

## Besondere Ereignisse
- **Verloren (Forgetting):** ein System ohne Heimatwelt-Status und ohne Schiffe gibt seinen Stern sofort in die Bank zurück.
- **Katastrophe (Catastrophe):** enthält ein System vier oder mehr Steine derselben Farbe, darf der Spieler am Zug alle Steine dieser Farbe in diesem System zurückgeben - kostenlos, zusätzlich zu den normalen Aktionen.
- **Supernova:** wird der letzte Stern eines Systems durch eine Katastrophe entfernt, gehen alle verbleibenden Schiffe dieses Systems sofort in die Bank.

## Begriffe für UI und Code
| Begriff | Bedeutung |
|---|---|
| Bank / Vorrat | gemeinsamer Vorrat außerhalb des Spiels |
| Heimatwelt | Startsystem eines Spielers |
| Stern | aufrechter Stein |
| Schiff | liegender Stein |
| verbunden | zwei Systeme ohne gemeinsame Sterngröße |
| befähigen | Schiff nimmt die Technologie (Farbe) eines anderen Steins an |
