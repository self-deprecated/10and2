# 10and2

The connector for [10 & 2](https://10and2.app), the iPhone and Android app that lets you talk to your coding agents on the drive.

Install it on the Mac, Windows, or Linux computer where your coding agents work: Claude Code, Codex, Copilot CLI, Gemini CLI, Cursor, Antigravity, VS Code, OpenCode, Pi or T3 Code. It can also follow your Lovable projects and v0 (Vercel) chats, reached by signing in. Then the voice in the app can tell you what they did and what's waiting on you, and follow up when you say yes.

```sh
npm install -g 10and2
10and2 setup
```

Setup finds the coding agents on this computer (and Lovable or v0, if you've signed in) and lets you switch off any you don't want 10 & 2 to reach. You can let 10 & 2 follow up, steer a session that's open, answer an agent's questions, start new work, and settle, snooze or archive. Each permission applies to every agent, and you can narrow it for one. Then setup opens your browser so you can approve this computer while signed in to your 10 & 2 account. The connector dials out and nothing dials in.

The connector reads threads from the projects you allow. Replies and linked documents you let it read can contain code. AI and speech providers can process that text. See [what leaves your computer](https://10and2.app/privacy/).

Finish the prompts in the terminal. With 10 & 2 Cloud, run `10and2 check` or tap **Check a reply** on your phone’s setup screen. Both show whether 10 & 2 could read one real reply. This leaves your threads unchanged and uses no minutes. If this computer doesn’t appear on your phone, run `10and2 whoami` and compare the accounts.

Keep this computer awake while you drive: closing a laptop's lid sleeps it, and takes it offline.

```sh
10and2 status        # whether it's connected, and what 10 & 2 can see and do
10and2 check         # check that 10 & 2 can read one reply, with no minutes needed
10and2 whoami        # which 10 & 2 account it's signed in to
10and2 agents        # choose again which agents to connect, and what 10 & 2 may do
10and2 project add   # register a brand-new project folder so it shows up on your phone (also: list, remove)
10and2 features      # list agent calls, linked documents and local checks
10and2 lovable login # follow your Lovable projects (or: 10and2 v0 login)
10and2 revoke        # disconnect this computer
10and2 uninstall     # remove everything 10and2 added: its service, hooks, extensions, Lovable/v0 sign-ins, settings and key
10and2 help          # everything else
```

New work in T3 Code, Claude Code, Codex, Gemini CLI, Copilot CLI, Cursor, Antigravity and VS Code can start on a coding model you name (in T3 Code, on the provider you name too), or the one you choose in the app's Settings → New threads → Coding model; otherwise, and in Pi, OpenCode, Lovable and v0, on the agent's own default. Starting from a brand-new empty `git` or `jj` folder? Run `10and2 project add` inside it so it appears under New thread right away (before any session has run there).

On a Mac, if your projects are in Documents, Desktop, Downloads or iCloud Drive, macOS asks whether “node” may open them once 10and2 runs at login: choose Allow, or turn it on later in System Settings, Privacy & Security, Files & Folders. `10and2 status` says when it's still off.

Needs Node 22.13 or newer. Setup and `10and2 status` say when one of your agents is too old for something 10 & 2 does, and how to update it.

Without a terminal (a script, Nix), every agent found is connected with everything allowed, and flags narrow it: `--agents=claude,pi` (only these; `lovable` and `v0` can be named once signed in), `--off=codex`, `--no-steer`, `--no-answer`, `--no-start`, `--no-follow-up`, `--no-tidy`, `--read-only`, `--later=off|send|start`, `--documents=off|project|all`. Given names, as in `--no-steer=codex`, a flag narrows only those agents.

## Installing

- **Node:** `node --version` should say 22.13 or newer. The Node Ubuntu and Debian ship is older. Install a current Node for yourself with [nvm](https://github.com/nvm-sh/nvm) (`nvm install 24`), fnm, Volta or Homebrew; none of them needs sudo.
- **`npm install -g` fails with EACCES:** your npm installs into a folder only root can write, usually because Node came from the system. Don't use sudo: everything 10and2 does afterwards would need it too. Use a Node from nvm (above), or point npm at a folder of your own: `npm config set prefix ~/.local`, with `~/.local/bin` on your PATH.
- **PowerShell:** Windows' default script policy blocks the `10and2.ps1` npm installs, so PowerShell says running scripts is disabled. Type `10and2.cmd` instead, or allow your own scripts once with `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`. Command Prompt and Git Bash aren't affected.
- **pnpm, Volta, fnm:** `pnpm add -g 10and2` and `volta install 10and2` work too, and the login service keeps working through their upgrades. A temporary copy from npx can't start at login. For a terminal-only connection, use `npx 10and2 setup --no-autostart`, then keep `npx 10and2 run` open.
- **Behind a company proxy:** set `HTTPS_PROXY` (and `NO_PROXY`) before setup; the login service is given them. Node 24.14 or newer uses them by itself; Node 22.21 to 24.13 only with `NODE_USE_ENV_PROXY=1` set as well, which setup says. A proxy address with a password in it isn't written into the login service.
- **TLS inspection:** 10and2 trusts the certificates your computer trusts (the Keychain, Windows' certificate store, or Linux's bundle in `/etc/ssl/certs`) besides Node's own, with Node 22.19 or newer. On an older Node, point `NODE_EXTRA_CA_CERTS` at your company's root certificate.
- **Where your agents keep their files:** setup reads `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `PI_CODING_AGENT_DIR`, `T3CODE_HOME` and the `XDG_*` folders from your terminal, and the login service is given the same, so run setup (or `10and2 autostart on`, after changing them) from a terminal that has them.

## Updating

Run `npm install -g 10and2` again, then `10and2 status`. Your computer stays paired. If an older version is still running, use `10and2 autostart on` to restart the login service. If you run the connector in a terminal, stop it and start `10and2 run` again.

Direct [Antigravity CLI](#antigravity) access and GitHub Copilot in VS Code need connector 0.17.0 or later. After upgrading, run `10and2 agents` to enable them.

## Starting at login

If you approved this computer but it stayed offline, install the connector permanently, then run `10and2 setup` again. It can start the login service using the existing pairing. Run `10and2 status` to confirm that the computer is connected.

On a managed computer, use the installer and settings your organization supplies. Setup checks the required credential store before opening the approval page. While connected, `10and2 status` shows the projects and actions allowed by both your local choices and your organization. Installing a system-wide managed login service turns off the personal connector's startup and keeps its settings and pairing. A managed configuration scoped to one job with `TENANDTWO_MANAGED_CONFIG` leaves the personal login service in place.

On a Mac it's a LaunchAgent; on Windows, an entry in the apps it starts at sign-in (Task Manager's Startup apps), with its log in `%USERPROFILE%\.local\state\10and2\10and2.log`; on Linux, a systemd user service. Logged in over SSH (a server, a VM), setup turns on systemd's lingering for your account so it keeps running after you log out and starts at boot; where that needs an administrator, it says to run `sudo loginctl enable-linger $USER`. `10and2 autostart off` turns it off again.

Without systemd (a container, WSL without systemd, Alpine), nothing starts it for you: keep `10and2 run` going some other way, for example in a tmux session, as your init system's service, or with a crontab line such as `@reboot 10and2 run --wait-for-credential >> ~/.local/state/10and2/10and2.log 2>&1` (give cron your PATH, so it finds `node` and your agents).

## Agent calls

`10and2 features calls` shows whether agents on this computer can request a call with `10and2 ask "..." --call` or `10and2 done "..." --call`. The local setting defaults to on. **Allow agents from your computer** on your phone defaults to off.

```sh
10and2 features calls off    # stop call requests, keeping any existing limits
10and2 features calls on     # allow updates, questions and call requests here
10and2 features reach notify # allow only updates
10and2 features reach off    # stop all agent messages here
```

`calls on` is shorthand for `reach call`. Turning calls off lowers `call` to `ask` and leaves `ask`, `notify` and `off` alone. Your organization can restrict these settings. The login service restarts after a change. If you run the connector in a terminal, restart `10and2 run` yourself.

On your phone, open **Settings → Calls → Ring Me Back** to allow agents and choose which computers can ring you. A request still needs a matching rule or watch. For questions, check that the unanswered-question rule under **Your rules** says **Can call you**. A request with `--call` can ring before the time in that rule.

## Checking for missed updates

The connector checks this computer for missed updates every **30 seconds** by default. A shorter interval can catch a missed change sooner and uses more CPU while idle. The connector responds to agent events without waiting for the next check. Snoozes and signals keep their own deadlines, and each agent keeps its own refresh schedule.

```sh
10and2 features poll          # show the saved interval on this computer
10and2 features poll 5        # check every 5 seconds
10and2 features poll default  # go back to 30 seconds
```

Use a positive whole number of seconds. The command restarts the connector if it's running as a login service. If you run it in a terminal, stop it and start `10and2 run` again. `10and2 status` shows the interval in use.

## Which threads 10 & 2 sees

10 & 2 sees every open T3 Code thread, however old, and settled ones for **14 days** after anything last happened in them. A message, a reply, opening a thread in T3 Code or settling it all count, so an old thread comes back as soon as you use it.

```sh
10and2 features settled          # show how far back settled threads go
10and2 features settled 60       # 60 days
10and2 features settled all      # every settled thread
10and2 features settled default  # go back to 14 days
```

`10and2 status` says how many older ones are left out, as does the app under Settings → Computers. Sessions of the other agents go back 14 days, settled or not, so a longer time here doesn't add any of theirs.

## Claude Code

10 & 2 works with the Claude Code sessions you run yourself, including ones open in a terminal: what you tell it reaches the session between its steps, or as its next turn, and shows there as `Message from @10-2`. Work 10 & 2 starts for you runs as a background session: `claude agents` lists it and `claude attach` opens it. When a session asks you a question or wants to go ahead with a plan, 10 & 2 reads it out and can answer it for you, while the terminal can still answer it too. Going ahead with a plan, and answering questions before Claude Code 2.1.332, need 10and2's Claude Code hooks, which setup offers to add (`10and2 hooks install` adds them later, `10and2 hooks uninstall` removes them). Needs Claude Code 2.1.280 or newer; 2.1.314 or newer to answer its questions, and 2.1.310 or newer for new work in a worktree. Before 2.1.321, which has background sessions, work 10 & 2 starts runs without a terminal to attach to.

## Codex

10 & 2 works with your Codex sessions through the Codex app-server that a Codex terminal uses: what you tell it reaches a session that's running between its steps, or starts its next turn, and it can answer Codex's questions, but never approves a command for it. A session open in an older Codex terminal or an editor gets your message once it's idle; answer or stop that one there. A closed session is continued within what this computer allows, and new work starts in the project or a fresh worktree inside it. Nothing to install. Needs Codex 0.156.0 or newer to see your sessions and start work, and 0.157.0 or newer for the rest.

## Pi

10 & 2 works with your Pi sessions too. What you tell it reaches a session open in Pi as if you'd typed it there, between its steps when it's busy. A closed session, or new work, runs in Pi in the background. Reaching open sessions needs 10and2's Pi extension, which setup offers to add (`10and2 pi install` adds it later, `10and2 pi uninstall` removes it). Pi runs its tools without asking, so what 10 & 2 runs there is held to what this computer allows: by default Pi can only read, with accept edits it can also change files in the project, and with full access it can run commands. While a Pi without the extension is running, closed sessions aren't continued, as that Pi could have them open. Needs Pi 0.80.5 or newer.

## OpenCode

With **OpenCode 2**, 10 & 2 works with all your sessions, open or closed, with nothing to install: it sends to them, answers their questions, stops them and starts new work. If a session may do more than this computer allows, a message makes it ask before the rest, and it goes on asking afterwards.

With **OpenCode 1**, 10 & 2 also works with existing sessions. Messages to an open session wait if it's busy. 10 & 2 can answer questions and leaves permission requests for you to handle in OpenCode. A closed session or new work runs in 10 & 2's own OpenCode server on this computer, within the permissions you've set.

OpenCode 1 needs version 1.14.34 or newer. To reach an open session, use 1.14.49 or newer with the OpenCode plugin that setup offers to add. Run `10and2 opencode install` to add it later or `10and2 opencode uninstall` to remove it. The first time you start OpenCode after adding the plugin, it needs internet access to install the plugin's dependencies.

## Gemini CLI and Copilot CLI

10 & 2 works with your Gemini CLI and GitHub Copilot CLI sessions: it reads them, and continues one you've closed, or starts new work in the project or a fresh worktree inside it, through the agent's own ACP mode (`gemini --acp`, `copilot --acp`), within what this computer allows. It never grants either a permission: a tool that asks first doesn't run, so give new work full access for it to edit and run things.

What you tell it reaches a Copilot session open in a terminal as if you'd typed it there, during its turn when it's busy, and it can answer Copilot's questions. That needs 10and2's Copilot extension, which setup offers to add (`10and2 copilot install` adds it later, `10and2 copilot uninstall` removes it); adding it turns on extensions in Copilot, which loads them only in folders you trust. A Copilot already open needs restarting. A Gemini session open in a terminal, or a Copilot one in an editor, isn't sent to yet: say it there, or close it and 10 & 2 can continue it. Gemini CLI refuses full access in a folder you haven't trusted in it. Needs Gemini CLI 0.68.0 or newer, or Copilot CLI 1.0.112 or newer.

## Cursor

Cursor became **Grok Build** in November 2026, and 10 & 2 works with both, as Cursor (connector 0.19.0 or later for Grok Build).

**Grok Build** needs nothing installed. 10 & 2 reads your sessions, sends to them while they're open, answers their questions, stops them, continues closed ones and starts new work. What you tell it to do can use only what this computer allows: by default, reading and asking.

**Cursor's own terminal program (`cursor-agent`) and editor** need 10and2's Cursor hook to take messages while a chat is open. Setup offers to add it (`10and2 cursor install` adds it later, `10and2 cursor uninstall` removes it), and chats already open in a terminal need restarting. It goes beside your own hooks in `~/.cursor/hooks.json`, and keeps a private log of those chats in `~/.cursor/10and2`, each for a month after its last message. A chat in the editor is known from the next thing you say in it. One that's working takes your message as its turn ends. A question in the terminal can be read out, but answer it there.

Closed terminal chats are continued within what this computer allows, and new work starts in the project or a worktree inside it. Needs cursor-agent 2026.11.19 or newer, and 2026.12.23 or newer to send to open chats or run with the least access.

## Antigravity

**Through T3 Code (connector 0.16.0 or later).** Enable Antigravity in T3 Code under Settings → Providers, sign in and check that it's available in your project. Keep T3 Code running and select it in `10and2 agents`. This connects the threads you use inside T3 Code.

**Directly (connector 0.17.0 or later).** Set up Google's Antigravity CLI (`agy` 1.6.3 or newer). 10 & 2 reads your conversations and, from 1.6.4, sends to the ones open in a terminal, answers their questions and stops them. For that on Linux, set Shared Server to `auto-start` in Antigravity's `/config` and restart it first. It continues conversations you've closed and starts work in a project or worktree within the permissions you set on that computer. It never grants permissions. If Antigravity runs every command without asking, 10 & 2 won't start work that has less than full access. The Antigravity desktop app and editor aren't supported.

## VS Code

10 & 2 works with GitHub Copilot's sessions in VS Code. While it's closed they can still be read, and continued if Copilot CLI is installed and signed in. While it's open, 10 & 2 sends what you say as if you'd typed it there, during a turn when it's busy, answers Copilot's questions, stops it, and starts new work in the project or a worktree. Nothing to install. It never grants a permission: answer those in VS Code. Needs VS Code 1.148 or newer, signed in to GitHub Copilot.

Claude and Codex sessions in VS Code aren't listed under VS Code.

## Lovable and v0

10 & 2 can follow your Lovable projects and v0 (Vercel) chats too, through their own servers: `10and2 lovable login` or `10and2 v0 login` signs this computer in through your browser (you can run either before or after `10and2 setup`). It reads what each one did and what it's waiting on. When you say yes, it sends a follow-up or starts something new, and it answers a plan or one of v0's questions. Each message it sends uses your credits there, as if you'd typed it. Approvals for a tool, a secret or a payment are answered in Lovable or v0 themselves. `10and2 lovable logout` or `10and2 v0 logout` signs out again; `10and2 lovable status` or `10and2 v0 status` says whether it's signed in and how many projects or chats it sees.

## Your own brain

Run the 10 & 2 server on your computer with your own AI key. Your server tracks your threads and stores your conversation history. Your threads bypass 10 & 2 Cloud.

Your AI provider processes selected thread content for briefings and calls, and your voice on calls. If you choose a cloud voice, your speech provider receives the text it reads. You pay your providers directly.

A one-time in-app purchase unlocks self-hosting ($9.99 in the US). You don't need a 10 & 2 account or subscription. Callbacks aren't available. Using your own AI key on a weekly plan still uses 10 & 2 Cloud.

```sh
10and2 brain setup
```

It asks for your AI API key (the kind the app's Settings → Your own AI key takes) and keeps it in a file only you can read. It connects this computer to the brain and offers to start both at login. Then it prints an access code for your phone.

Your phone talks to the brain over HTTPS. With [Tailscale](https://tailscale.com), run `tailscale serve --bg 8790` once on that computer. In the app, open Settings → Advanced → Self-hosted setup, or tap "I run my own server" when you sign in. Enter `https://<this computer>.<your tailnet>.ts.net` and the access code. Any other HTTPS reverse proxy to `127.0.0.1:8790` works too.

To connect another computer to it, run this on that computer:

```sh
10and2 setup --brain=https://<brain computer>.<your tailnet>.ts.net --token
```

Then run the `10and2 brain add …` line it prints on the brain's computer.

```sh
10and2 brain status    # whether it's running, and which computers it accepts
10and2 brain status --code    # the phone's address and access code again
```

[10and2.app](https://10and2.app) · [Privacy](https://10and2.app/privacy/) · [Terms](https://10and2.app/terms/)
