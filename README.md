# AI Tab Recorder

Record a browser tab's audio and turn it into text on your Windows PC. You choose the website and approve tab sharing in Chrome. Use the recorder's buttons for a single recording, or ask an AI assistant to manage several videos from one instruction. Whisper handles transcription locally in either mode.

**Double-click `Choose AI.cmd` to start.** Pick your assistant or press **M** to record manually. The launcher sets up the recorder on first use.

**Want a Windows shortcut?** Double-click `Create shortcut.cmd` in the extracted folder. It creates `Lesson Recorder.lnk` beside the launcher. You can copy it to your desktop. The shortcut opens the same chooser so you can enter your own website.

## What you need

| Requirement | Details |
| --- | --- |
| Windows PC | Use 64-bit Windows with [Google Chrome](https://www.google.com/chrome/) installed. AI control opens a dedicated Chrome profile. |
| Node.js and npm | Install [Node.js](https://nodejs.org/en/download) version 22 or later and include npm. |
| Python | Install [64-bit Python 3.12](https://www.python.org/downloads/windows/). Enable the Python launcher or put Python 3.12 on your PATH. |
| Internet for setup | Setup downloads the program dependencies. The first transcription downloads the Whisper base speech model. Later transcriptions use the cached model and your CPU. |
| An AI client for chat control | Choose one of the terminal clients below and sign in with your own account. Manual recording and transcription work without an AI account. |

## Make your first recording

1. Download **AI-Tab-Recorder-Windows.zip** from the [latest GitHub release](../../releases/latest). Right-click it, choose **Extract All**, open the extracted project folder, and double-click **`Choose AI.cmd`**. The first run installs the recorder dependencies and can take a few minutes.
2. Pick your assistant. In the dedicated Chrome tab, type a website address or paste a full link, such as a YouTube video or playlist. A bare domain or domain and path opens with HTTPS. If the recorder already has an idle website open, press **K** to keep it or **N** to enter a new address.
3. Ask the assistant **“Start recording this tab.”** When Chrome prompts you, select the website tab, enable **Share tab audio**, and click **Share**. Wait for the recorder to confirm it is recording, then play the audio.
4. Ask **“Stop recording and show me the text file.”** Keep the recorder open while it transcribes. Open the saved `.txt` file in Notepad or any text editor. The matching `.webm` file contains the audio.

**Prefer to use buttons?** Press **M** in the chooser or double-click **`Start recorder.cmd`**. Click **Open a website** and enter your URL, or use a tab you already have open in the same browser. Click **Record tab audio**, choose the tab, and enable **Share tab audio**. Click **Stop and save** when finished. If you already have a recording, **Transcribe a WebM file** accepts an audio WebM.

## Choose an assistant

Install the client you plan to use so its command works in a Windows terminal. Sign in through that client's own prompt. The recorder's setup installs its recording dependencies separately.

| Assistant | Client for the launcher |
| --- | --- |
| Codex | Install [Codex CLI](https://developers.openai.com/codex/cli/). The launcher connects its recorder tools for this session. |
| Claude | Install [Claude Code](https://code.claude.com/docs/en/quickstart). |
| Grok | Install [Grok Build](https://docs.x.ai/build/overview). |
| Kimi | Install OpenCode v1 with `npm install -g opencode-ai@1.19.6`. Choose your Kimi Code Plan or Moonshot API account in the launcher. |
| GLM | Use the same OpenCode v1 installation. Choose your Z.AI Coding Plan or Z.AI API account. |

Try **“Check whether you're recording”**, **“Pause the video”**, or **“Which section is playing?”** The browser controller checks visible titles and accessible media elements. Sites with custom players, protected media, or no visible section titles may offer fewer controls. Play the media yourself if the site requires a user gesture. Chrome captures the audio at the speed you hear it.

## Record several videos with one instruction

Open the first video in the dedicated tab and give the assistant a stopping point.

> Record this video and the next two. When each one ends, let autoplay advance. If it stays on the finished video, click Next. Stop after the third video and tell me where the transcripts are.

Keep the assistant running. It can start capture, check playback, click a uniquely labeled **Next** link or button on a supported site, and issue **Stop** at your requested endpoint. Chrome asks you to choose the tab and share its audio on the first capture.

In AI mode, the recorder starts a new file when it detects a different video in the shared tab, including when a YouTube playlist autoplays. It checks periodically, so a cut can fall shortly after the transition. If the player exposes too little information to distinguish videos, use **Stop** and **Record** between them. Manual mode saves one file from **Record** to **Stop**.

## Where your files go

Open **Downloads → AI Tab Recorder** in your Windows home folder. Each saved recording has an audio file (`.webm`) and, when speech recognition succeeds, a plain-text transcript (`.txt`). The recorder uses available title information for naming and falls back to a timestamp. Repeated titles receive a number.

The dedicated browser profile, local speech model, and playback history live under `%LOCALAPPDATA%\AI Tab Recorder`. The recorder handles capture and transcription locally. Your selected AI client uses its own provider when you give it prompts, page information, or a saved transcript to summarize.

## Commands and troubleshooting

Open PowerShell in the extracted project folder to run the controller yourself. In the first command, an empty new session opens the website field. An existing session returns to its current tab.

```powershell
node .\lesson.cjs open
node .\lesson.cjs status
node .\lesson.cjs start
node .\lesson.cjs stop
node .\lesson.cjs close
```

- **Change websites.** Enter the address in the dedicated tab or run `node .\lesson.cjs go "https://example.org"` with your URL. Run `node .\lesson.cjs --help` for the other commands.
- **After downloading an updated version**, double-click `Setup.cmd` in the new folder to refresh the installed components.
- **Sign-in is blocked in the controlled browser.** With recording stopped, run `node .\lesson.cjs signin "https://example.org"` with your site's address. Sign in yourself, close the dedicated sign-in window, then run `node .\lesson.cjs open "https://example.org"` with the same address. You can also use manual recording from your regular signed-in Chrome.
- **The file is silent.** Share a browser **tab**, enable **Share tab audio**, and check that the recorder's level meter moves while the page is playing.
- **Chrome asks you to select the dedicated tab again on an HTTP site.** Try the site's HTTPS address. Manual mode also lets you select the tab directly.
- **Audio saved, transcription failed.** The local server accepts WebM uploads up to 1 GiB. Transcription of an uploaded file supports up to two hours of decoded audio. If transcription fails after the server saves the audio, the WebM stays in your output folder. You can retry with **Transcribe a WebM file** or run the command below on the saved file.

```powershell
& "$env:LOCALAPPDATA\AI Tab Recorder\venv\Scripts\python.exe" .\transcribe.py "PATH_TO_YOUR_RECORDING.webm"
```

## License

You can use, modify, and redistribute AI Tab Recorder under the [MIT License](LICENSE).
