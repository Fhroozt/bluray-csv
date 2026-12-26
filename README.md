# blu-ray.com → Letterboxd

Verktyget läser en officiell CSV-export från blu-ray.com och skriver en Letterboxd-importfil per lista. Vilka filmer som hamnar på vilken lista styr du själv i `config/lists.yaml`.

Letterboxd skrapas inte, och blu-ray.com:s samlingssidor crawlas inte. Filmdata hämtas från TMDb:s officiella API. En saknad box kan slås upp en gång mot en produktsida på blu-ray.com. Det beskrivs under automatisk boxmatchning.

Varje samlingsbox delas upp i enskilda filmer. Resultatet är en UTF-8-CSV per lista, med kolumnerna `tmdbID`, `imdbID`, `Title`, `Year` och `Directors`. Ett TMDb- eller IMDb-id ger en exakt träff vid importen.

## Exportera samlingen från blu-ray.com

1. Logga in på blu-ray.com.
2. Öppna **Collection**.
3. Välj **Export**.
4. Välj **Export as CSV instead**.
5. Spara filen.

Exporten har ett känt fel: rubrikraden saknar kolumnen ASIN, men varje datarad har det fältet mellan EAN och Release date. Verktyget rättar till det. `Release date` är skivans datum, inte filmens år, och kan vara felaktigt (`December 31 1969`). Det datumet används inte som årtal. 4K-titlar slutar med ` 4K`. Samma film kan finnas både som vanlig Blu-ray och som 4K.

## Lägg filen här

```text
data/export.csv
```

Committa och pusha filen. GitHub Action körs då och skriver listorna.

När konverteringen har lyckats flyttar Actionen filen till `data/archive/export-YYYY-MM-DD_HHMMSS.csv`, till exempel `export-2026-11-27_115500.csv`. Tiden är lokal tid i Europe/Stockholm, inte UTC. Finns det filnamnet redan blir det `export-YYYY-MM-DD_HHMMSS-2.csv`, sedan `-3`, och så vidare. Inget skrivs över.

Därefter behålls bara de nyaste filerna i `data/archive/`. Standard är fem. Äldre filer tas bort och följer med i samma commit som arkivet. Sorteringen använder tidsstämpeln i filnamnet. Ett gammalt namn utan klockslag, `export-YYYY-MM-DD.csv`, räknas som 00:00:00 den dagen. Suffixet `-2` är nyare än filen utan suffix när tidsstämpeln är densamma. Antalet styrs av `keep` i `config/archive.yaml`.

Nästa export lägger du åter som `data/export.csv`.

## TMDb-nyckel

1. Skapa ett konto på [themoviedb.org](https://www.themoviedb.org/).
2. Öppna [Settings → API](https://www.themoviedb.org/settings/api) och begär en API-nyckel (Developer).
3. Använd **v3 API key** (nyckeln, inte bara read access token).

Lokalt:

```bash
export TMDB_API_KEY=din_nyckel
```

På GitHub: **Settings → Secrets and variables → Actions → New repository secret**. Namnet ska vara exakt `TMDB_API_KEY`.

Saknas variabeln avbryter `br2lb generate` direkt:

```text
TMDB_API_KEY is not set. Create a v3 API key at https://www.themoviedb.org/settings/api and export TMDB_API_KEY, or add it as a repository secret named TMDB_API_KEY for GitHub Actions.
```

Nyckeln krävs varje körning. Uppslagningar sparas i `cache/tmdb.json`, som ska committas, så att nästa körning inte frågar om samma filmer igen och träffarna ligger still.

## Köra lokalt

```bash
python -m venv .venv
source .venv/bin/activate
pip install -e ".[dev]"
pytest
export TMDB_API_KEY=din_nyckel
br2lb generate
```

`br2lb inspect` läser exporten och skriver `output/reports/suspected-box-sets.md` utan att anropa TMDb. Använd den för att se vilka titlar som saknas i boxkartan innan första TMDb-körningen.

Kör kommandona från repo-roten. Alla sökvägar går att peka om, till exempel `br2lb generate --export data/export.csv`.

## Listorna

Reglerna ligger i `config/lists.yaml`. De tre första listorna är:

| Lista | Fil | Regel |
| --- | --- | --- |
| Filmer under 100 minuter | `output/under-100-minutes.csv` | speltid ≤ 99 minuter, alla format |
| Filmer på Blu-ray | `output/bluray.csv` | vanlig Blu-ray, inte 4K |
| Filmer på 4K UHD | `output/4k.csv` | titlar som slutar på ` 4K` |

Varje skiva räknas. En vanlig Blu-ray och en 4K av samma film ligger i båda formatlistorna. Inom en lista skrivs filmen en gång, eftersom Letterboxd ändå inte kan ha samma film två gånger. Har filmen mer än ett exemplar i hela samlingen får raden en anteckning i kolumnen `Review`, som vid listimport blir Notes, till exempel `1x Blu-ray, 1x 4K` eller `8x Blu-ray`. Ordningen är Blu-ray, sedan 4K, sedan övriga format. Ett enda exemplar får ingen anteckning. Finns det redan text i `Review` läggs ägandet till efter den. Raderna sorteras på engelsk titel. Matchade + omatchade är samma antal som filmerna efter box-split. Överhoppade titlar blir inga filmrader och räknas för sig.

Lägg till en lista genom att kopiera ett block:

```yaml
  - name: "Svenska thrillers"
    filename: svenska-thrillers.csv
    description: "Kort beskrivning som bara syns i rapporten."
    rules:
      formats: [bluray, 4k]
      max_runtime: 99
      genres:
        include: [Thriller]
        exclude: [Horror]
    include:
      - tmdb_id: 550
      - title: "The Hireling"
    exclude:
      - title: "The Animatrix"
```

- `formats` kan vara `4k`, `bluray` och `dvd`. Utelämna fältet om alla format ska med. En DVD-skiva (inga Blu-ray-skivor i exporten, och titeln slutar inte på ` 4K`) får formatet `dvd`.
- `min_runtime` och `max_runtime` är inklusive, i minuter. Under 100 minuter är alltså `max_runtime: 99`. Speltiden kommer från TMDb. Saknas den utelämnas filmen från listor som har en speltidsregel, och titeln nämns i sammanfattningen.
- `genres.include` kräver minst en av genrerna. `genres.exclude` tar bort filmen om den har någon av dem. Namnen är TMDb:s engelska: Action, Adventure, Animation, Comedy, Crime, Documentary, Drama, Family, Fantasy, History, Horror, Music, Mystery, Romance, Science Fiction, TV Movie, Thriller, War, Western.
- `include` tar med filmen även om reglerna säger nej. `exclude` tar bort den även om reglerna säger ja. `exclude` vinner över `include`.

TV-säsonger (titel som `Season 1`, `Säsong 2`, `Complete Series`) hoppas över och listas inte. Enskilda TV-filmer blir kvar. Vill du ta bort dem kan du exkludera genren `TV Movie` eller lägga titeln under `skip` i `config/overrides.yaml`.

## Boxar

`config/box_sets.yaml` mappar exportens titel till filmerna i boxen. Nyckeln ska matcha kolumnen Title, inklusive ` 4K`. Skiftläge och rak eller typografisk apostrof spelar ingen roll.

```yaml
sets:
  "Ocean's Trilogy 4K":
    uncertain: false
    notes: "Soderbergh, inte 1960 års Ocean's 11."
    films:
      - title: "Ocean's Eleven"
        year: 2001
      - title: "Ocean's Twelve"
        year: 2004
      - tmdb_id: 298
        title: "Ocean's Thirteen"
        year: 2007
```

`year` är bioåret och används bara som ledtråd till TMDb. `tmdb_id` hoppar över sökningen. `format` på en film (`4k`, `bluray` eller `dvd`) används när boxen blandar format. Annars ärvs formatet från exporttiteln.

Kartan är ifylld för boxarna i samlingen. Poster med `uncertain: true` ska du läsa igenom. Osäkerheten står i `notes`. Det gäller särskilt:

- The Werner Herzog Collection (årtal på några kortfilmer skiljer sig mellan källor)
- Wim Wenders: A Curzon Collection (några allmänna titlar)
- The Japanese Godfather Trilogy (Radiance engelska titlar, TMDb kan ha de japanska)
- Lars Von Trier: A Curzon Collection (Medea är en TV-film, Nymphomaniac är två volymer)
- Time to Play: Films by Jacques Rozier (`Du côté d'Orouët` är daterad både 1971 och 1973)
- Underworld Chronicles (Fudoh är markerad som 4K, Agitator är en allmän titel)

Kortfilmer som ligger på skivorna och finns som egen film på Letterboxd är egna rader, med titel, år och `tmdb_id` när det finns. Letterboxd hämtar från TMDb, så en TMDb-film räcker som belägg. `uncertain: true` på en filmrad betyder att det inte är bekräftat att just den filmen ligger på skivan. Raden tas ändå med. Ingen listfilter och ingen antals- eller regissörskontroll tar bort filmer som redan står i kartan, så de kan hamna i listan under 100 minuter. Dokumentärer och intervjuer som bara är extramaterial är inte egna rader, utom när utgåvan räknar dem som egna filmer, till exempel Sad Hill Unearthed och Les Blanks Burden of Dreams. Jean Vigos kortfilmer är med. The Animatrix ligger på Blu-ray inuti 4K-boxen och är markerad `format: bluray`.

En titel som ser ut som en box (Collection, Trilogy, Anthology, Films by, N-Film, Chapters, Saga) eller som ligger på flera skivor, och som saknas i kartan, fylls i automatiskt. Se nästa avsnitt. Flera skivor är ofta bara en film med bonusdisc. Tysta den så här:

```yaml
not_box_sets:
  - "Fight Club 4K"
```

`br2lb inspect` skriver rapporten över misstänkta titlar utan att slå upp något. `br2lb generate` gör uppslagningarna.

## Automatisk boxmatchning

För varje ny, olöst titel provas källorna i den här ordningen. Första säkra träffen vinner och skrivs in i `config/box_sets.yaml` med fältet `source`. Nästa körning rör inte den boxen igen. En box som redan står i kartan slås inte upp på nytt, och filmerna i den tas inte bort för att regissören eller skivantalet inte stämmer. Det gäller Les Blanks filmer i Herzog-boxen, filmerna som inte är Refns i Pusher-boxen, och kortfilmerna.

1. **blu-ray.com produktsida** (`source: bluray-com`). Sökning på EAN, UPC eller titel, sedan en enda produktsida (`/movies/<slug>/<id>/`). Listan under "This Blu-ray bundle includes the following titles" används, tillsammans med ett angivet filmantal som `4 Movies`. Stämmer inte antalet med listan, eller med ett antal i själva titeln, kastas träffen. Sidan märks `uncertain: false` när filmantalet finns och stämmer, annars `uncertain: true`. Högst ett produktuppslag per ny titel och körning, några sekunder mellan anropen, vanlig webbläsar-User-Agent och gzip. Ett svar som inte är HTTP 200, eller som innehåller `error42`, stoppar blu-ray.com för resten av körningen och nästa källa provas. Samlingssidor crawlas inte. Stäng av med `resolvers.bluray_com: false` i `config/box_sets.yaml`. Standard är på.
2. **TMDb-samling** (`source: tmdb-collection`). Används bara när titeln själv säger hur många filmer det är (`5-Film`, `Trilogy` = 3, `4 Chapters`, `Three Films`). Antalet måste stämma exakt. En person som namnges i titeln, till exempel Daniel Craig eller Sean Connery, måste höra till filmerna. Antalet ska också vara rimligt mot antalet skivor. Stämmer det inte kastas samlingen, och verktyget lägger aldrig till fler filmer än titeln anger.
3. **Regissörens filmografi** (`source: director-filmography`) för titlar som "A Curzon Collection", "Collected Works" eller "Films by X". Förslag från TMDb, högst så många filmer som titeln eller skivantalet säger. Alltid `uncertain: true`.
4. **Språkmodell**, bara om miljövariabeln `LLM_API_KEY` finns. Annars hoppas steget över utan fel. Valfritt `LLM_API_BASE` (standard `https://api.openai.com/v1`) och `LLM_MODEL` (standard `gpt-4o-mini`). Anropas bara när inget tidigare steg gav en lista. Alltid `uncertain: true`, `source: llm`. På GitHub lägger du nyckeln som secret med samma namn. Saknas den gör Actionen inget LLM-anrop.

Wikidata används inte.

Nya och osäkra träffar, och titlar som inte gick att lösa, samlas i `output/reports/box_sets_review.md`. Actionen committar den uppdaterade `config/box_sets.yaml` tillsammans med listorna.

## När en titel inte matchar

TMDb-sökning kräver exakt titel (engelsk titel eller originaltitel), med årtal ±1 när boxkartan har ett år. En delträff gissas inte. Omatchade och tvetydiga titlar hamnar i `output/reports/unmatched.md` med kandidater.

Lägg in träffen i `config/overrides.yaml`. Värdet kan vara bara TMDb-id, eller `[id, speltid]` / `{tmdb_id:, runtime:}` om TMDb saknar speltid (t.ex. under-100-listan):

```yaml
overrides:
  "Calendar": 10573
  "Play": 77777
  "Villa Vennely": [308896, 92]

skip:
  - title: "Example Show Season 1"
    reason: "TV-säsong"
```

Nyckeln är filmtiteln som söks: exporttiteln utan ` 4K` och utan edition-ord, eller titeln i boxkartan. För en film inuti en box ska nyckeln vara filmtiteln, inte boxens namn.

## Filer som skrivs

```text
output/under-100-minutes.csv
output/bluray.csv
output/4k.csv
output/reports/summary.md
output/reports/unmatched.md
output/reports/suspected-box-sets.md
output/reports/box_sets_review.md
output/reports/under-100-minutes.diff.md
output/reports/bluray.diff.md
output/reports/4k.diff.md
cache/tmdb.json
```

Varje diff visar vad som lagts till och tagits bort jämfört med föregående CSV. Första körningen räknar alla rader som nya.

Letterboxd tar inte emot filer på 1 MB eller mer. Blir en CSV så stor står det i `summary.md`.

Vill du slå upp en misslyckad titel igen, kör `br2lb generate --refresh-unmatched`. En redan matchad film ligger kvar i cachen. Ta bort filmens post i `cache/tmdb.json` om du vill hämta detaljerna på nytt.

## Importera till Letterboxd

Gör så här för varje CSV. Importen finns i desktopvyn.

1. Skapa listan på Letterboxd om den inte redan finns. Ett filnamn motsvarar en lista.
2. Öppna listans redigeringssida och välj import.
3. Ladda upp CSV-filen från `output/`.
4. På bekräftelsesidan, välj **completely replace the existing list items** så att listan ersätts av filen.
5. Bekräfta. Det finns ingen ångra efter det steget.

Filen är UTF-8. Kolumnerna kan stå i valfri ordning. `tmdbID` och `imdbID` ger exakt träff. `Title`, `Year` och `Directors` finns med som reserv. Citattecken inuti ett fält är escapade med bakstreck, som Letterboxd ber om. Det ska inte finnas ett mellanslag direkt efter avgränsande kommatecken.

Dokumentation: [letterboxd.com/about/importing-data](https://letterboxd.com/about/importing-data/).

## GitHub Action

`.github/workflows/letterboxd-lists.yml` gör två saker:

- **test** kör `pytest` på varje pull request, och på push som rör exporten, konfigurationen eller koden.
- **generate** körs vid push av de filer som workflowen lyssnar på, och vid manuell körning (Actions → Letterboxd lists → Run workflow). Finns `data/export.csv` anropar den TMDb, fyller i nya boxar, skriver CSV:erna, rapporterna och cachen, flyttar exporten till `data/archive/`, tar bort arkivfiler utöver `keep` och committar `output/`, `cache/tmdb.json`, `config/box_sets.yaml` och arkivet, inklusive borttagningarna, i samma commit.

Saknas `data/export.csv` avslutas jobbet utan fel. Meddelandet är `Nothing new to convert: data/export.csv is not present.` Det gäller både en senare push och en manuell körning när det inte finns någon ny export.

Actionen committar inte om inget ändrats. Committen som arkiverar exporten är märkt `[skip ci]`, så den startar inte en ny körning och faller inte på att filen har flyttats. Manuell körning har ett val för att söka om titlar som inte matchade förra gången.

CSV:erna och rapporterna laddas också upp som artifact. Om branchen är skyddad och committen inte får pushas ligger filerna kvar där.

Actionen behöver secret `TMDB_API_KEY`. Saknas den avbryts jobbet med ett tydligt fel innan något anropas.

## Tester

```bash
pip install -e ".[dev]"
pytest
```

Testerna kör inga riktiga TMDb- eller blu-ray.com-anrop. De täcker CSV-tolken (ASIN-kolumnen som saknas i rubriken, tom ASIN, kommatecken i titeln, `-1` i numeriska fält), box-uppdelning, filtren mot en fejkad TMDb-klient, och de automatiska boxkällorna (fel antal filmer, `error42`).

## Det här behöver du göra

`data/export.csv` ligger i repot. Nästa lyckade körning av Actionen konverterar den och flyttar den till `data/archive/`.

1. Lägg en ny export som `data/export.csv` när samlingen har ändrats, och pusha.
2. Skapa en v3-nyckel hos TMDb och lägg den som secret `TMDB_API_KEY` om den inte redan finns. Exportera samma variabel lokalt om du kör verktyget på din dator.
3. Pusha exporten, eller kör Actionen manuellt. Första körningen tar en stund. Därefter räcker cachen. När den är klar finns exporten i `data/archive/`, inte kvar som `data/export.csv`.
4. Läs `output/reports/box_sets_review.md` och `output/reports/unmatched.md`. Nya boxar fylls i automatiskt. Kontrollera dem som är `uncertain: true`, tysta vanliga filmer på flera skivor, och fyll i `config/overrides.yaml` där en enstaka film är tvetydig. Vill du att en språkmodell ska föreslå de boxar som fortfarande saknas, lägg till secret `LLM_API_KEY`.
5. Skapa de tre listorna på Letterboxd och importera CSV:erna med **completely replace the existing list items**.

## Webbappen: Blu-ray-samlingen (Home · Library · Stats)

I mappen `app/` finns en klientbaserad webbapp (Vite, inget serverbehov) byggd på samma blu-ray.com-export som br2lb-pipelinen ovan. Den har tre flikar: **Home** med ägaren profiler, favoritval (stjärna = fäst på Home, ordning kan ändras) och statistikförslag; **Library** med sök/filter/sortering, manuell tillägg/redigera/radera, import av valfri `.csv`- eller `.xlsx`-fil (flexibel kolumnmappning, dra-och-släpp) och export tillbaka till CSV; samt **Stats** med format, årtionde, genre, studio, land, speltid och årsintervall.

All data lagras lokalt i webbläsaren (localStorage). Inköpspriser är dolda som standard överallt (Home, Library, Stats och exporter) och demodata seedas utan några priser alls; med brytaren "Show prices" på visas priser som rena summor utan valutahantering. Se `app/README.md` för körinstruktioner och fältmappningen. Demoseedet (`app/src/seed.json`, 169 titlar) genereras av `tools/build_seed.py` från en blu-ray.com-export med priser borttagna.
