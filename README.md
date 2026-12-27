# opencode-supabase-memory

**Start a project at home and pick up where you left off at the office.**
This plugin saves project facts and decisions in Supabase so OpenCode can recall
them on any computer. Use the same Supabase database and project name on each
machine. By default, the project name is the repository folder name.

OpenCode automatically looks up relevant memories by matching words in notes
and entity names as you work. The plugin stores individual notes in Supabase,
not full chat transcripts, and needs no embedding API or vector extension.

## Quick start

### 1. Install the plugin

Add `opencode-supabase-memory@latest` to the `plugins` list in
`~/.config/opencode/opencode.jsonc`. Keep any existing plugins.

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-supabase-memory@latest"]
}
```

Run `/reload` in OpenCode to create `~/.config/opencode/opencode-supabase-memory.jsonc`.

### 2. Connect to Supabase

Create a project in the [Supabase dashboard](https://supabase.com/dashboard)
or open an existing one. In the plugin settings file created above, fill in
the `supabase` section:

| Field | Where to find it |
| --- | --- |
| `url` | **Connect → Project URL**. Use `https://<project-ref>.supabase.co` without `/rest/v1`. |
| `secretKey` | [Settings → API Keys](https://supabase.com/dashboard/project/_/settings/api-keys) → **Secret keys**. Use an `sb_secret_…` key. |
| `accessToken` | For first-time setup, [generate a personal access token](https://supabase.com/dashboard/account/tokens) with permission to run SQL in the project. |

**Keep credentials private.** The secret key grants full database access.
Never paste credentials into chat or save them in the repository's settings template.

To use environment variables, leave the corresponding fields empty and set
`SUPABASE_URL`, `SUPABASE_SECRET_KEY`, and `SUPABASE_ACCESS_TOKEN` in the
OpenCode process environment. The plugin doesn't load `.env` files.

### 3. Verify the connection

Save the file, run `/reload`, then run `/memory`. Look for `connected: true`.
The plugin sets up the database automatically. Once connected, you can clear
`accessToken` and revoke the setup token in Supabase.

Try saving a fact in your project:

```text
/memory Remember that the development server runs on port 8080.
```

## Continue on another computer

Install the plugin on the second computer and enter the same Supabase URL and
secret key. Leave `accessToken` empty. Run `/reload`, open the same project,
and try:

```text
/memory What port does the development server use?
```

Use the same repository folder name on both computers. Parent paths can differ.
Give unrelated repositories distinct names to keep their memories separate.

## Manage memories

Open [127.0.0.1:4848](http://127.0.0.1:4848) on the computer running OpenCode
to search, add, edit, or delete notes. Deletions cannot be undone in the plugin.

**The local web interface has no password.** Anyone on the computer can manage
all projects in the connected database. On shared machines, set `web.enabled`
to `false`. Keep the port private.

## Memory settings

Edit `~/.config/opencode/opencode-supabase-memory.jsonc` and run `/reload`
after making changes.

- **Language:** Set `memory.language` to `"en"` for new notes in English.
  The default is `"ru"` (Russian). Existing notes and chat language stay unchanged.
- **Automatic saving:** By default, OpenCode can save decisions as you work
  and extract facts when it summarizes a long conversation. Extraction uses
  additional model tokens. Keep secrets out of conversations.
- **Manual saving:** To save only when prompted, set `memory.agentInstructions`,
  `memory.autoCapture`, and `memory.captureOnCompaction` to `false`.
