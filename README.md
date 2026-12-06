# FrameStitch

**A frame-accurate video cutter and stitcher for Windows, built on FFmpeg.**

Drop in your recordings and they line up on one timeline. Cut out the pauses and
loading screens, add titles, transitions and music, and export with **smart cut**:
the original video is copied byte for byte and only the few frames next to each cut
are re-encoded. A two-hour session exports in about the time it takes to copy the
file, with no generation loss.

Made for gameplay recordings from OBS (H.264, HEVC and AV1) and camera footage
(Sony XAVC S and other open-GOP H.264/HEVC).

---

## Features

- **Smart cut export.** Whole GOPs are stream-copied and only the frames between a
  cut and the next keyframe are re-encoded, matched to the source's codec, profile,
  bit depth and colour. The result is frame-exact, and the export dialog shows how
  many frames will be re-encoded (usually well under 1%). A clip with a different
  resolution or frame rate (e.g. camera slow motion) is re-encoded on its own,
  cropped to fill the frame, and the rest is still copied.
- **H.264, HEVC and AV1**, 8- and 10-bit, in MP4 or MKV. Open-GOP camera files are
  spliced cleanly by rewriting a few header bits, without re-encoding a picture.
- **Loading-screen finder.** Scans the timeline for near-black stretches (game
  loading screens) so you can review and cut them all at once.
- **Audio editing.** Separate audio tracks, unlinking, per-clip volume, mute and
  lock, and an automatic mix on export. Audio can run past the end of the video:
  the extra stretch shows and exports as black.
- **Match audio.** Syncs a phone or field-recorder track to your camera clips by
  comparing their sound, to within a millisecond, with clock-drift correction.
- **Titles.** Any installed or loaded font, outline, shadow, box, fades and
  animations (slide, pop, typewriter, word by word). They're rendered from the
  font outlines at the export resolution, so 4K titles stay sharp.
- **Pictures.** PNG, JPG, SVG, WebP, BMP, GIF and AVIF, as full-screen stills
  between clips or as overlays (logos, picture-in-picture) you can move, resize and
  fade. Drawn at the export resolution; SVGs stay vector-sharp at any size.
- **Transitions.** Cross dissolve (using handles), dip to black or white, zoom
  blur and blur, with matching audio crossfades.
- **GPU export.** *Re-encode everything* mode can use AMD AMF, NVIDIA NVENC or
  Intel Quick Sync.
- **NLE-style editing.** Ripple trims, J/K/L shuttle, snapping, in/out marks,
  reverse clips, unlimited undo, auto-saved projects (`.fsproj`).

## Install (Windows 10/11, 64-bit)

1. Download `FrameStitch-win64-<version>.zip` from the
   [latest release](https://github.com/PlsGiveMeVisualStudioMicrosoft/FrameStitch/releases/latest),
   or build it yourself (see [Build from source](#build-from-source)).
2. Unzip it anywhere (e.g. `C:\Tools\FrameStitch`) and run `FrameStitch.exe`. The app
   isn't code-signed, so SmartScreen may warn: click **More info → Run anyway**.
3. On first launch it asks for FFmpeg. Click **Download FFmpeg** (about 90 MB, an
   official build from [BtbN/FFmpeg-Builds](https://github.com/BtbN/FFmpeg-Builds),
   saved to `%APPDATA%\FrameStitch\ffmpeg`), or **Choose folder…** if you already
   have `ffmpeg.exe` and `ffprobe.exe`. A folder named `ffmpeg` next to
   `FrameStitch.exe`, or FFmpeg on your `PATH`, is also picked up automatically.
4. Optional: **Help → Run Self-Test**. It cuts a generated clip at awkward points
   in all three export modes and checks every output frame (about 20 seconds).

## Quick start

1. **Drag your recordings onto the window.** Several files are added in name order
   (OBS's date-based names come out chronological). Dropped on the preview or the
   timeline, they're added to the end of the timeline; dropped on the **Media**
   panel, they only go into the Media panel, ready to drag onto the timeline later.
2. **Find loading screens:** *Find loading screens* (`Ctrl L`) → *Scan timeline*.
   Click a result to jump to it (it's marked In/Out), uncheck any that aren't
   loading screens, then click *Cut N checked*.
3. **Cut by hand:** put the playhead on the first frame to remove, press `I`, move
   to the last frame, press `O`, press `Delete`. Or split with `Ctrl D` and delete
   clips. `←` / `→` step single frames.
4. **Export** (`Ctrl E`) → *Smart cut*.

Projects save as `.fsproj` (`Ctrl S`). Unsaved work is kept automatically and
offered back if the app closes unexpectedly.

**Reverse a clip:** select it (or put the playhead on it) and choose
**Edit → Reverse Clip**. FrameStitch renders a reversed copy, picture and sound, into
a `FrameStitch Reversed` folder next to the original file (progress in the status
bar), then the clip plays backwards. It's encoded like smart cut's re-encoded
frames, so the export can still copy it. **Reverse Clip** on a reversed clip makes
it play forwards again.

## Export modes

| Mode | What it does | Use it for |
|---|---|---|
| **Smart cut** (default) | Copies whole GOPs, re-encodes only the frames between each cut and the next keyframe (x264 / x265 / SVT-AV1, quality 12, preset slow). Every copied segment is verified; anything that can't be copied safely is re-encoded instead. Clips from files with a different resolution, frame rate or codec than the project are re-encoded whole, scaled and cropped to fill the frame; everything else is still copied. | Almost everything. Frame-exact, near-lossless, fast. |
| **Lossless (keyframe cuts)** | Copy only, no re-encoding at all. Each cut moves outward to the nearest keyframe. | When you don't need exact frames. Can't draw titles or transitions. |
| **Re-encode everything** | Encodes the whole timeline, optionally on the GPU (AMF, NVENC, Quick Sync; AV1 on the GPU for AV1 sources). | Changing the codec or output size. |

Audio is always rebuilt sample-exactly from the sources, mixed into one track and
encoded once (AAC 320 kbps by default; FLAC or PCM for MKV). *Smooth audio at cuts*
(on by default) adds 5 ms fades at every cut so they don't click.

With titles and transitions, smart cut re-encodes only the keyframe-aligned
stretches that contain them and copies everything else. Black stretches (gaps, and
audio that runs past the video) are encoded once in a short chunk and repeated, so
they add almost no export time.

**Tip:** smart cut re-encodes up to one keyframe interval per cut, so a shorter
keyframe interval in OBS (*Settings → Output → Keyframe Interval*: 1–2 s) means
fewer re-encoded frames.

**AV1:** recordings from OBS (AMD AMF, NVIDIA NVENC or SVT-AV1), 8- or 10-bit, work
in all three modes, and the preview plays them directly (hardware decoding on Radeon
RX 7000/9000 and GeForce RTX 30/40/50). Each joined segment carries its own sequence
header, so the result plays in VLC, mpv, Chrome, Firefox and on YouTube.

## Audio editing

- **Import audio** (music, voice-over…) with **Add media** or by dragging it onto
  the window. Drag it from the Media panel onto an audio track, or below the last
  track to make a new one. Dragging a *video* onto an audio track uses just its sound.
- **Unlink** (`Ctrl Alt L`) moves a video clip's own audio onto an audio track, where
  you can move, trim, split and delete it on its own.
- **Audio clips:** drag to move (also to another track), drag an edge to trim,
  `Ctrl D` splits, `Delete` removes, `Ctrl C` / `Ctrl V` copy and paste. Drag the **volume line** for clip volume
  (−∞ to +6 dB).
- **Fades:** drag the small white handle in a clip's top-left or top-right corner
  inward to fade it in or out. The preview and the export follow the same ramp.
  (For a video clip's own sound, unlink it first, or use a transition.)
- **Tracks:** **M** mutes a track and the **padlock** locks it.
- **Ripple** (toolbar button or `R`, on by default): deleting, trimming, moving and
  inserting video pushes the clips after it and every unlocked audio track and
  title along, so everything stays in sync. Turn it **off** and nothing gets
  pushed: drag clips anywhere on the timeline (they overwrite whatever they land
  on), deletes and trims leave a gap, empty spots play and export as black, and
  audio and titles stay exactly where they are.
- **Past the end of the video:** the timeline, playhead and playback extend to the
  end of the last audio clip or title, so you can edit music that runs on after
  the footage. That stretch exports as black. Muted tracks don't extend the export.

## Match audio (separate mic or phone)

Open **File → Match Audio** (`Ctrl M`):

1. **+ Add recordings** (or drop them on the tab).
2. **Match recordings to videos.** Each video is matched by comparing the camera's
   own sound with the recording, to within a millisecond. It works with one long
   recording spanning many clips or one per clip, and corrects clock drift.
3. Tick **Mute camera audio**. The mic audio plays in its place, and the camera's
   sound fills in wherever the recording doesn't cover.

Matched audio stays linked to each video file (the **MIC** lane), so every cut
applies to it. Nudge it a frame with **◀ Earlier / Later ▶**, or **Unmatch** it.

## Titles

**Title** in the toolbar (or `T`) adds a 4-second title at the playhead and opens
the **Inspector**:

- Multi-line text, any Unicode (including emoji).
- Any installed font, or **Load font…** for a `.ttf`, `.otf`, `.woff` or `.woff2`
  file (variable weights supported). Projects store the font's path; a missing
  font shows **Locate…** like a missing video.
- Size, colour, opacity, alignment, letter and line spacing, **outline**,
  **shadow**, and a rounded **box** behind the text.
- **Position** presets, or drag the title in the viewer (sides change the wrap
  width, corners scale; it snaps to the centre, hold `Alt` to stop that).
- **Fade in / out** and **animations**: slide, scale / pop, typewriter, word by word.

Titles are rendered from the font outlines at the export's own resolution, with
edges converted to the video's colour matrix and range, so they match the preview
with no dark fringes. On the timeline they work like clips: move, trim, split,
copy / cut / paste, undo. The eye button hides a text track and hidden tracks
aren't exported.

## Pictures

Add pictures (PNG, JPG, SVG, WebP, BMP, GIF, AVIF) with **Add media** or by dragging
them onto the window. They're listed under **Pictures** in the Media panel.

- **Full-screen stills:** drag a picture onto the video track (V1). It's 5 seconds
  long; drag its edges to change that. It's fitted inside the frame with black bars,
  never cropped or stretched, and is silent. Pictures dropped onto the preview or
  the timeline from Explorer are added this way, at the end.
- **Overlays:** drag a picture above the video track (onto a text track, or above
  them all for a new one), onto the viewer, or use **Overlay at playhead**. PNG,
  WebP and SVG transparency is kept. In the viewer, drag it to move it and drag a
  corner to resize it: it always keeps its shape, the opposite corner stays put
  (`Alt`: resize from the centre), and the size snaps to the picture's own pixel
  size. The Inspector has width, **Own size / Fit frame / Fill frame**, opacity,
  corner positions, shadow, fades and slide / pop animations.
- **Sharpness:** pictures are decoded at full resolution (EXIF rotation and colour
  profiles applied) and drawn with high-quality resampling straight at the export
  resolution, then converted to the video's own colour matrix. A picture shown at
  its own size (100%) is copied pixel for pixel; SVGs are redrawn as vectors at
  whatever size they end up. The Inspector warns when a photo is blown up past
  its own size.
- Stills and overlays are copied, cut, pasted, split and undone like clips and
  titles. Smart cut re-encodes only the seconds they cover, at the effects quality.

## Transitions

**Transition** in the toolbar (or `Ctrl T`) puts a 1-second cross dissolve on the
cut nearest the playhead. Click it to change it in the Inspector:

- **Cross dissolve** uses frames past each cut (handles). If a clip doesn't have
  enough, the transition shortens automatically (shown in orange).
- **Dip to black / white**, **Zoom blur** and **Blur**.

Drag its edge to change the length; **Apply to all cuts** copies it everywhere.
Audio follows with an equal-power crossfade (or a fade down and up for dips).

## Keyboard

| Key | Action |
|---|---|
| `Space` | Play / pause |
| `←` `→` | One frame back / forward |
| `Shift ←` `Shift →` | One second back / forward |
| `J` `K` `L` | Reverse / stop / forward (press again for 2×, 4×…); hold `K` + tap `J`/`L` to step |
| `↑` `↓` | Previous / next edit point |
| `Shift ↑` `Shift ↓` | Previous / next detected loading screen |
| `Ctrl D` (also `Ctrl B`) | Split at playhead (video, titles and camera sound, or only the selected clips) |
| `Delete` / `Backspace` | Ripple delete: the In/Out range if set, otherwise the selected clips |
| `Shift Delete` | Delete and leave a gap |
| `Ctrl Shift [` / `]` | Trim clip start / end to playhead |
| `I` `O` `X` `Alt X` | Mark in / out / mark clip / clear marks |
| `N` | Snapping on / off |
| `R` | Ripple on / off |
| `T` | Add a title at the playhead |
| `Ctrl T` | Add a transition at the nearest cut |
| `Ctrl C` `Ctrl X` `Ctrl V` | Copy / cut / paste video clips, audio clips and titles (pasted at the playhead) |
| `Ctrl Alt L` | Unlink the selected clip's audio |
| `Ctrl M` | Match audio |
| `Ctrl L` | Find loading screens |
| `Ctrl E` | Export |
| `=` `-` `Shift Z` | Zoom in / out / fit (`Ctrl`+scroll zooms at the mouse) |
| `Ctrl Z` / `Ctrl Shift Z` | Undo / redo |
| `F1` | All shortcuts |

## Preview

The preview uses Chromium's built-in player with two decks, so the next clip is
pre-loaded and cuts play without a pause. If a file can't be decoded (for example
HEVC on a PC without HEVC support), a small preview copy is made automatically;
exports always use the original files. For multi-track recordings, pick the
preview audio track in the dropdown next to the volume slider.

## Build from source

Needs [Node.js](https://nodejs.org/) 22 or newer.

```bash
npm install
npm start            # run the app
npm run package-win  # portable Windows build in dist/FrameStitch-win32-x64/
```

`package-win` works from Windows, Linux or macOS. FFmpeg isn't bundled; the app
downloads it on first launch or finds it as described in [Install](#install-windows-1011-64-bit).

### Project layout

| Path | What's in it |
|---|---|
| `main.js` | Electron main process: windows, menus, settings, finding / downloading FFmpeg, IPC |
| `preload.js` | The bridge between the renderer and the main process |
| `renderer/js/state.js` | Timeline model: clips, tracks, ripple edits, undo |
| `renderer/js/timeline.js` | Timeline drawing and mouse editing |
| `renderer/js/player.js` | Two-deck preview playback and audio mixing |
| `renderer/js/titles.js` | Title and picture-overlay layout and drawing (shared by preview and export) |
| `renderer/js/images.js` | Picture decoding (raster and SVG), thumbnails and high-quality drawing |
| `renderer/js/fxcore.js` | Transition and title timing maths shared by preview and exporter |
| `renderer/js/app.js`, `panels.js`, `inspector.js`, `util.js` | App wiring, media / export / match panels, the Inspector, helpers |
| `src/exporter.js` | Export engine: smart cut, lossless and re-encode plans, effects, concat |
| `src/splice.js` | Open-GOP H.264 / HEVC splicing (header rewriting, no re-encode) |
| `src/media.js` | FFprobe / FFmpeg helpers: analysis, keyframes, waveforms, black detection, encoders |
| `src/sync.js`, `src/sync-core.js` | Audio matching for external recordings |
| `src/fonts.js` | Font file parsing and system font listing |
| `src/selftest.js` | The in-app frame-exact self-test |
| `src/reverse.js` | Reversed copies of clips (chunked, constant memory) |
| `src/unzip.js` | Minimal ZIP extractor for the FFmpeg download |

## Changes

**1.5.0**
- **Pictures** (PNG, JPG, SVG, WebP, BMP, GIF, AVIF): full-screen stills on the
  video track (fitted with black bars) and overlays above it that can be moved,
  resized (shape kept), faded, animated and given a shadow. Rendered at the
  export resolution for sharp results; SVGs stay vector.

**1.4.10**
- Files dropped on the Media panel only go into the Media panel, not onto the
  timeline. Dropping on the preview or timeline still adds them to the timeline.

**1.4.9**
- Fix: after opening a project (e.g. on restart), titles in the preview could be
  drawn twice too big and off to the side. Exports weren't affected.

**1.4.8**
- Copy, cut and paste (`Ctrl C` / `Ctrl X` / `Ctrl V`) work on video and audio clips
  too, not just titles. Audio pastes onto its own track if there's room, otherwise
  the next track down. Video is inserted at the playhead (Ripple on) or placed
  over what's there (Ripple off).

**1.4.7**
- Fix: Reverse Clip failed with "Blocked channel clip:reverse".

**1.4.6**
- **Ripple** toggle. On (default): edits push the clips and audio after them, as
  before 1.4.3. Off: clips go wherever you put them, gaps are black, and nothing
  else moves.

**1.4.5**
- **Edit → Reverse Clip**: plays a clip backwards, sound included.

**1.4.4**
- Smart cut handles clips with a different resolution, frame rate or codec: only
  those clips are re-encoded (scaled and cropped to fill the frame), the rest is
  still copied. The preview crops them the same way.

**1.4.3**
- Cutting, trimming or moving video no longer chops or shifts imported audio
  (music, voice-over). (Replaced by the Ripple toggle in 1.4.6.)
- Deleting a selected video clip together with a selected audio clip removes the
  whole audio clip.

**1.4.2**
- Fade handles on audio clips: drag a top corner inward to fade in or out.

**1.4.1**
- The timeline, playhead and playback extend past the last video clip to the end
  of audio clips and titles, and that stretch exports as fast black.
- Black stretches are encoded once as a short chunk and repeated in the join.

**1.4.0**
- Titles with fonts, outline, shadow, box, fades and animations.
- Transitions: cross dissolve, dip to black / white, zoom blur, blur.
- 5 ms audio fades at cuts.
