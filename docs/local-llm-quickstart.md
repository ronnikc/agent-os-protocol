<!-- SPDX-License-Identifier: Apache-2.0 -->

# Local LLM & Fresh-Machine Quickstart (Windows, macOS & Linux)

Run full Agent OS Protocol multi-agent teams locally with **Unsloth Desktop**, **Ollama**, **LM Studio**, or any cloud API (**Anthropic**, **OpenAI**, **Gemini**) — with **zero external vendor CLI required** — and optionally bridge into a Remote Lobby when you are ready for team collaboration.

---

## 1. Check & Install Prerequisites on a Fresh Machine

Run the cross-platform Environment Doctor to see what is already installed and get exact copy-paste install recipes for your OS:

```bash
node bin/agent-os.mjs doctor
```

Or install missing tools directly for your operating system:

### Windows (PowerShell)
```powershell
winget install --id OpenJS.NodeJS.LTS -e
winget install --id Git.Git -e
winget install --id GitHub.cli -e
winget install --id Microsoft.PowerShell -e   # Optional upgrade to PowerShell 7 (pwsh)
```
*(Agent OS automatically detects `pwsh`, falls back to Windows PowerShell 5.1 `powershell.exe`, and also supports `AGENT_OS_SHELL=git-bash`.)*

### macOS (Homebrew)
```bash
brew install node@22 git gh
brew install --cask powershell   # Optional cross-platform PowerShell 7
```
*(Agent OS defaults to `zsh` → `bash` on macOS.)*

### Linux (Ubuntu / Debian / Fedora / Arch)
```bash
# Ubuntu / Debian
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs git gh

# Fedora
sudo dnf install -y nodejs git gh

# Arch
sudo pacman -S nodejs npm git github-cli
```
*(Optional PowerShell 7 on Linux: `sudo snap install powershell --classic` or `sudo apt-get install -y powershell`.)*

Configure Git & GitHub CLI (recommended for PR workflows):
```bash
git config --global user.name "Your Name"
git config --global user.email "you@example.com"
gh auth login
```

---

## 2. Connect Your Local LLM (Unsloth Desktop, Ollama, or LM Studio)

### Option A — Unsloth Desktop (Anthropic-Compatible `/v1/messages`, Bearer Auth)
1. Start **Unsloth Desktop** and load a tool-capable local model (e.g., Qwen3-Coder, Gemma 3, Llama 3.3).
2. Unsloth Desktop listens on `http://127.0.0.1:8888` by default.
3. Run the guided setup CLI (writes non-secret defaults to `.env`):
   ```bash
   node bin/agent-os.mjs setup --provider unsloth-local --base-url http://127.0.0.1:8888 --model unsloth/qwen3-coder-30b --write-env .env --test
   ```
4. If your Unsloth gateway requires a token, export it in your shell (never commit tokens to git):
   - **Windows PowerShell:** `$env:UNSLOTH_AUTH_TOKEN = "your-local-token"` (or `ANTHROPIC_AUTH_TOKEN`)
   - **macOS / Linux:** `export UNSLOTH_AUTH_TOKEN="your-local-token"`

### Option B — Ollama or LM Studio
```bash
# Ollama (default http://127.0.0.1:11434/v1)
node bin/agent-os.mjs setup --provider ollama-local --model qwen2.5-coder:14b --write-env .env --test

# LM Studio (default http://127.0.0.1:1234/v1)
node bin/agent-os.mjs setup --provider lmstudio-local --model local-model --write-env .env --test
```

---

## 3. Launch Localhost Panel & Deploy Agents + Skills (No Coding Required)

```bash
npm install
npm run build-sdk
npm run agent-os-panel
```

Open **`http://127.0.0.1:4800`** in your browser:

1. **Verify Setup (Optional):** Click **⚙ Setup Wizard** in the Day-1 Quickstart banner to verify your system tools, auto-detect Unsloth / Ollama / LM Studio, and run a 1-turn **Test Connection & Tool-Calling** check.
2. **Pick Runtime & Adaptive Harness:**
   - Choose **`Local / Cloud API (Unsloth / Ollama / BYOK)`** in the Runtime dropdown.
   - Leave **Harness** on **`Auto`** — Agent OS automatically uses **`Structured`** typed tools (`read_file`, `edit_file`, `search_files`, `git_status`, `run_shell`, plus MCP tools) for local open-weights models and **`Minimal Shell`** + `context_manage` for frontier cloud models.
3. **Launch a Starter Team in 1 Click:**
   - Non-developers: click **▶ Research & Assistant (2)**.
   - Developers: click **▶ Solo Dev (2)** or **▶ Full-Stack Squad (4)**.
4. **Deploy Custom Agents & Skills Easily:**
   - Click **Create Agent** → choose a ready-made template (*Research & Writing Assistant*, *Operations & Docs Helper*, *Data & Spreadsheet Analyst*, *Code Builder*, *QA & UX Reviewer*) → click **Create & Deploy Agent**.
   - Click **Skills Studio** → open **1-Click Packs** to equip curated skill bundles (*Research & Writing Pack*, *Local AI Coding Pack*, *Product & QA Pack*, *Security & Governance Pack*), or click **+ New** to add a plain-English skill and activate it immediately.

---

## 4. Optionally Bridge Localhost to a Remote Lobby (Swarm Mode)

You can work 100% locally first, then bridge into a shared Remote Lobby whenever you want team coordination:

1. In the **⚙ Setup Wizard**, enter your Remote Lobby HTTPS URL under **3. Optional Remote Lobby Bridge** and click **Test Bridge** (verifies `/health` and `/api/v1/agent-lobby/discover`).
2. Or configure via CLI:
   ```bash
   node bin/agent-os.mjs setup --lobby-url https://your-lobby.example.com --write-env .env
   ```
3. **Security Defaults (Non-Negotiable):**
   - `AGENT_OS_ALLOW_REMOTE_EXECUTION=0` stays **OFF** by default so remote lobbies cannot execute commands on your machine without your explicit opt-in.
   - Set `AGENT_OS_REQUIRE_SIGNED_APPROVALS=1` to require cryptographically verified Ed25519/ES256 operator `DecisionReceipt` signatures before applying sandbox diffs or approving loop checkpoints.
   - All BYOK provider keys and Unsloth tokens stay local and are stripped from every shell tool subprocess (`buildSanitizedToolEnv()`).
