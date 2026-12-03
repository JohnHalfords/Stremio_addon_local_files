

For download, go to the [Github page](https://github.com/JohnHalfords/Stremio_addon_local_files).

# Stremio Local NAS Add-on

A small, self-hosted Stremio add-on that plays your own video files from a NAS or a local folder inside Stremio, with IMDb metadata, one home-screen row per library and automatic subtitles.

Written by John Halfords and Claude (Anthropic). Released under the MIT License.

# Stremio Local NAS Add-on

A small, self-hosted [Stremio](https://www.stremio.com/) add-on that plays **your own video files** (from a NAS share or any folder on your server) inside Stremio's interface, with IMDb metadata, posters, one home-screen row per library and automatic subtitles.

It does not fetch, index or provide any content. It only offers the files that already sit on your own storage.

## Features

- **One home-screen row per library** (for example Films, Archive, Series).
- **IMDb matching through Cinemeta**, the metadata add-on built into Stremio. Posters, descriptions, ratings and episode lists come from Stremio itself.
- **Your files show up as an extra stream** (named "Local") when you open a film or episode, in any catalog or search result.
- **Series** are recognised by `S01E02` in the file name and mapped to the episode list.
- **Items that cannot be matched stay visible** (with Stremio's placeholder poster) and are still playable, so you can see what is missing and fix it.
- **Loose video files** in a library folder are playable as they are, without any matching.
- **Subtitles:** `.srt` files next to a video are offered to Stremio. The language comes from the file name.
- **Several libraries and several shares**, each with its own folder.
- **Manual fixes** through `overrides.json` when a title is matched wrongly.
- Supports `.mkv`, `.mp4`, `.m4v` and `.avi`. No database, no Docker: Node.js plus a few JSON files.

## How it works

```
Stremio ──https──> Caddy ──/TOKEN/addon/*──────────> this add-on (Node.js, port 8005)
   │                 │
   │                 └─/TOKEN/files/<library>/*────> your files (local disk or mounted NAS share)
   └── plays the video URL that the add-on handed over
```

The add-on only answers questions ("which films do you have?", "where is this file?"). The video itself is served by an ordinary web server (Caddy in the examples) straight from your folders, so seeking works and the add-on itself stays tiny.

## Requirements

- A Linux server that can read your media (local disk or a mounted NAS share). Tested on Ubuntu.
- **Node.js 18 or newer** (the code uses the built-in `fetch`). Node 22 LTS is a good choice.
- A web server with **HTTPS** that can serve static files and reverse-proxy. Stremio only accepts remote add-ons over HTTPS. Caddy examples are included.
- A host name that points to your server (a DuckDNS name is fine) and ports 80/443 forwarded if you want to use it outside your home network.

## Installation

### 1. Get the code

```bash
git clone https://github.com/johnhalfords/Stremio_addon_local_files.git
cd Stremio_addon_local_files
npm install
```

(Without Node.js 22 yet? On Ubuntu: `curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -` and then `sudo apt install -y nodejs`.)

### 2. Make a secret token

```bash
openssl rand -hex 16
```

Write it down. It becomes part of every URL (`YOUR-TOKEN` below) and is what keeps strangers out.

### 3. Describe your libraries

```bash
cp libraries.example.json libraries.json
nano libraries.json
```

See [Configuration](#configuration) for what every field means.

### 4. Set up the web server

Use `Caddyfile.example` as a starting point. The important rules:

- one `handle_path /YOUR-TOKEN/addon/*` block that proxies to the add-on (port 8005);
- one `handle_path /YOUR-TOKEN/files/<name>/*` block **per library**, where `<name>` is the `name` of the library and `root` is its `dir`.

Then reload Caddy: `sudo systemctl reload caddy`.

The user that runs Caddy (usually `caddy`) must be able to read the media folders. Test it:

```bash
sudo -u caddy ls /mnt/nas/Movies | head
```

### 5. Run the add-on as a service

Use `nas-addon.service.example`, fill in your user name, the path and `FILES_URL` (`https://YOUR-HOST/YOUR-TOKEN/files`), then:

```bash
sudo cp nas-addon.service.example /etc/systemd/system/nas-addon.service
sudo nano /etc/systemd/system/nas-addon.service
sudo systemctl daemon-reload
sudo systemctl enable --now nas-addon
journalctl -u nas-addon -f
```

After the first scan the log shows a line like `Index ready: 120 films, 5 series, 80 subtitle files`.

Quick check without Stremio:

```bash
curl -s localhost:8005/manifest.json | head -c 400
```

### 6. Install it in Stremio

In Stremio go to *Add-ons* and paste:

```
https://YOUR-HOST/YOUR-TOKEN/addon/manifest.json
```

Some apps (for example Android TV) do not offer installing by URL. Install the add-on on the desktop or web app with the same account; it is synchronised to your other devices.

## Configuration

### `libraries.json`

A list of libraries:

| Field   | Required | Meaning |
|---------|----------|---------|
| `name`  | yes | Technical key, used in the URLs and in the Caddy block. Use lower-case letters, digits and hyphens, no spaces. Must be unique. |
| `type`  | yes | `movies` or `series`. |
| `dir`   | yes | Absolute path of the folder on the server. |
| `label` | no  | The row title on the Stremio home screen. Anything goes (spaces, accents). Without it `name` is shown. Stremio adds the type itself ("Films - Movie"). |

### Environment variables

| Variable       | Required | Default | Meaning |
|----------------|----------|---------|---------|
| `FILES_URL`    | yes | - | Public base URL of the file server, for example `https://host/TOKEN/files`. |
| `PORT`         | no  | `8005` | Port of the add-on. |
| `SCAN_MINUTES` | no  | `30` | Minutes between two library scans. A scan is light: it reads folder listings and only asks Cinemeta about new items. |

### Folder layout

**Films** (`type: movies`): one folder per film, named `Title (Year)`, with the video file inside.

```
Movies/
  Tenet (2020)/
    Tenet.2020.1080p.mp4
    Tenet.2020.1080p.en.srt
    Tenet.2020.1080p.nl.srt
  Some Film, The (2010)/
    some film.mkv
  A Loose File.mkv          <- played as it is, no matching
```

- Text after the year is allowed (`Title (2004) Theatrical`), the title is everything before `(year)`.
- The year may differ by one from IMDb; that is accepted.
- Two folders that match the same IMDb film (for example two versions) become one film with two streams.
- A film whose video lies in a sub folder is not found; put the file directly in the film folder.

**Series** (`type: series`): one folder per series, any sub folders, and an `SxxExx` in every file name.

```
Series/
  Person of Interest/
    Season 3/
      Person.of.Interest.S03E01.720p.mkv
```

Series folders have no year, so the add-on takes the result with the same name, or else the first result. Check the matches and fix wrong ones in `overrides.json`.

### Subtitles

A subtitle file must start with the name of the video file and end with `.srt`: `<video name>[.<language>].srt`.

- `film.nl.srt` is Dutch, `film.en.srt` English. Codes known out of the box: `nl`, `en`, `de`, `fr`, `es` (and their three-letter forms). Add more in the `LANG` table in `server.js`.
- `film.srt` without a language is offered as "unknown language".
- Stremio picks the subtitle automatically when it matches the subtitle language you set in the player settings.

### `overrides.json`

Fixes a wrong or missing match by hand: the name of the folder (or of a loose file) and the IMDb id you want.

```json
{
  "Some Film, The (2010)": "tt0000000",
  "Some Series": "tt0000001"
}
```

The id is in the URL of the title on imdb.com. **Use real ids only.** See `overrides.example.json`. Rename a folder and the old override no longer applies, so change the key as well.

## Updating and rescanning

- Add, rename or remove files and folders: they appear after the next scan (`SCAN_MINUTES`), or at once after `sudo systemctl restart nas-addon` (a restart takes seconds because matches are cached).
- The cache (`cache.json`) remembers matches per folder name. Delete it to match everything again.

### When do I have to reinstall the add-on in Stremio?

Stremio stores only the **manifest**. Catalog contents are fetched fresh every time. Remove and reinstall the add-on when the manifest changes: a library added, removed or renamed, a new `label`, or a new version number. Changing files, matches, overrides or subtitles never needs a reinstall.

## Troubleshooting

Follow the log with `journalctl -u nas-addon -f`.

| Log line | Meaning | What to do |
|----------|---------|------------|
| `NO MATCH: lib/Folder (2010)` | No IMDb match (title not found, or the year is more than one off). | Fix the folder name, or add an override. |
| `NAME NOT "Title (Year)": ...` | The folder name has no `(year)`. | Rename it or add an override. |
| `NO VIDEO INSIDE: ...` | No mkv/mp4/m4v/avi directly in the folder. | Check the folder (films in sub folders are not found). |
| `SAME IMDb ID: ...` | Two folders are the same film and were merged into one with two streams. | Usually intended. |
| `Series meta failed: ...` | Cinemeta has no data for that id. | Check the id on imdb.com; wrong match: add an override. |
| `NO EPISODE NUMBER: ...` | A file in a series folder has no `SxxExx`. | Rename the file. |
| `Library not readable: ...` | The folder is missing or not mounted. | Check the mount; the other libraries keep working. |

Common mistakes:

- **Items appear but do not play:** the library has no Caddy block, or the word after `/files/` differs from the library `name`, or Caddy cannot read the folder.
- **Poster is grey:** the item is not matched (see `NO MATCH`), or Cinemeta has no poster for it. Items without a poster are listed first in each row so you can spot them.
- **A film shows in the wrong row, or twice:** a film is listed in every library that holds a folder for it.
- **Spaces in a file name:** handled automatically, URLs are encoded. Test a file by hand with `curl -sI "https://HOST/TOKEN/files/films/Folder%20(2020)/file.mp4"`; you want `HTTP/2 200` and `accept-ranges: bytes`.

## Security

- The only protection is the **secret token** in the URL. Anyone who knows it can download everything in the folders you serve. Use a long random token, do not share the manifest URL, and generate a new token if it leaks (change it in the Caddyfile and in `FILES_URL`, then reinstall the add-on).
- Serve only the folders you need, one block per library. Never serve a whole disk.
- Keep the NAS password out of `/etc/fstab` if other people use the machine (use a `credentials=` file with `chmod 600`).
- Keep the machine and Caddy up to date. `npm audit` may report issues in dependencies of `stremio-addon-sdk`; review them before exposing the server to the internet.

## Limitations

- Tested by the author on one setup (Ubuntu server, Stremio on Android TV and in the browser). Your experience may differ.
- No transcoding: if your player cannot play a file (some codecs in `.avi`, for example), it will not play.
- A series that cannot be matched is listed but not playable.
- Image-based subtitles inside a video and subtitles in other formats than `.srt` are not handled by this add-on.
- The add-on is meant for your own use. It cannot be listed in Stremio's public community add-on catalog, because its URL points at your private files.

## Credits

Written by **John Halfords and Claude (Anthropic)**. The code was developed step by step in a conversation with Claude, an AI assistant, and every step was tested on a real setup by the author. As with any code you run on a server that is reachable from the internet, read it before you use it.

## License

MIT, see [LICENSE](LICENSE).

