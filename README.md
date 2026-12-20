# MarkFlow

A Markdown workspace that runs in the browser, works offline and can sync your notes to your own Google Drive.

**Try it: <https://mark-flow.netlify.app>** (no account needed)

![A release checklist in MarkFlow's preview, with two of three items ticked](docs/screenshot.webp)

## What it does

- **Live checklists:** tick a checkbox in the preview and the Markdown source changes with it.
- **Diagrams:** Mermaid code blocks are drawn in the preview.
- **Offline:** notes are saved in the browser, and the app can be installed on a phone or desktop.
- **Import and export:** drop in a `.md` file, or download a note as one.
- **Google Drive sync (optional):** notes go to a hidden app folder in your own Drive. There is no MarkFlow server.

Built with Next.js 16, React 19, TypeScript, Zustand, Dexie (IndexedDB), unified/remark and Tailwind CSS.

## How it works

```mermaid
flowchart LR
  Editor --> Store[Zustand store]
  Preview -- checkbox click --> AST[Markdown syntax tree] --> Store
  Store -- saves 600 ms after the last change --> DB[(IndexedDB)]
  DB <--> Sync[Sync engine] <--> Drive[Google Drive app folder]
```

**The Markdown text is the only source of truth.** A checkbox click doesn't edit the preview. `lib/markdown.ts` parses the note into a syntax tree, flips that one item and writes the tree back to Markdown. Counting items in the tree, and not with a regular expression, means a `- [ ]` inside a code block isn't mistaken for a task.

**IndexedDB comes first, Drive second.** Every edit is saved locally, so the app never waits for the network. Sync runs when you connect or press the sync button.

**Sync compares each note's last edit time** (`lib/sync.ts`):

| On this device | In Drive | Result |
|---|---|---|
| Newer | Older | Upload |
| Older | Newer | Download |
| Exists | Missing | Upload |
| Missing | Exists | Download |
| Deleted here | Not edited since | Mark as deleted in Drive |
| Not edited since | Marked as deleted | Delete here |

A deletion needs its own record (a tombstone), because a missing note is ambiguous: it could be deleted, or simply new. So a deleted note leaves a small empty marker in Drive, and every other device that sees it deletes its copy too. If the note was edited after it was deleted elsewhere, the edit wins and the note comes back.

A note is never deleted just because Drive doesn't have it. Otherwise, connecting a different Google account would wipe every note on the device.

## Known limits

- If the same note is edited on two devices between syncs, the newer edit wins and the older one is replaced.
- Ticking a checkbox rewrites the whole note from the syntax tree, so formatting such as `*` bullets can change to `-`.

## Run it locally

Needs Node.js 20.9 or newer.

```bash
npm install
npm run dev     # http://localhost:3000
npm run build
```

<details>
<summary>Set up Google Drive sync</summary>

You need your own Google OAuth client ID:

1. In the [Google Cloud Console](https://console.cloud.google.com/), create a project and enable the **Google Drive API**.
2. Set up the **OAuth consent screen** as *External* with the scopes `drive.appdata`, `userinfo.email` and `userinfo.profile`, and add your account as a test user.
3. Create an **OAuth client ID** of type *Web application*, with `http://localhost:3000` (and your own domain) as an authorized JavaScript origin.
4. Paste the client ID into the sync settings in the app's sidebar and connect.

</details>

## Where things are

| Path | What it holds |
|---|---|
| `app/page.tsx` | The workspace: sidebar, editor and preview |
| `components/` | Editor, preview, Mermaid diagrams, file import and sync status |
| `lib/markdown.ts` | Checkbox changes and progress counts |
| `lib/sync.ts` | Google Drive sync |
| `store/useDocumentStore.ts` | App state and autosave |
| `db/dexie.ts` | IndexedDB tables |
| `public/sw.js` | Service worker for offline use |
