import * as vscode from 'vscode'
import { execSync } from 'child_process'

// ── TYPES ─────────────────────────────────────────────────────
interface CommitResult {
  type: string
  scope: string
  subject: string
  body: string[]
  breaking: boolean
  breakingDescription: string
  fullMessage: string
}

// ── SYSTEM PROMPT ─────────────────────────────────────────────
const SYSTEM_PROMPT = `You are an expert at writing conventional commit messages.

Generate a properly formatted conventional commit message based on the input provided.

CONVENTIONAL COMMIT FORMAT:
<type>(<scope>): <subject>

<body>

RULES:
- type must be one of: feat, fix, refactor, chore, docs, style, test, perf, ci, build, revert
- scope is optional but recommended
- subject must be lowercase, no period at the end, max 72 characters
- subject must be in imperative mood ("add feature" not "added feature")
- body bullet points start with "- " and explain WHAT and WHY
- if breaking change add "BREAKING CHANGE: <description>" at the end

Return ONLY valid JSON, no other text:
{
  "type": "fix",
  "scope": "auth",
  "subject": "handle expired token gracefully",
  "body": ["check token expiry before making API calls", "redirect to login on 401 response"],
  "breaking": false,
  "breakingDescription": "",
  "fullMessage": "fix(auth): handle expired token gracefully\\n\\n- check token expiry before making API calls\\n- redirect to login on 401 response"
}`

// ── HELPERS ───────────────────────────────────────────────────
function getConfig() {
  const config = vscode.workspace.getConfiguration('commitGen')
  return {
    apiKey: config.get<string>('apiKey') || '',
    model: config.get<string>('model') || 'llama-3.3-70b-versatile',
    includeBody: config.get<boolean>('includeBody') ?? true,
    autoInsert: config.get<boolean>('autoInsert') ?? true,
  }
}

function getStagedDiff(workspaceRoot: string): string {
  try {
    const diff = execSync('git diff --cached', {
      cwd: workspaceRoot,
      maxBuffer: 1024 * 1024 * 5,
    }).toString()
    return diff.trim()
  } catch {
    return ''
  }
}

function getStagedFiles(workspaceRoot: string): string {
  try {
    const files = execSync('git diff --cached --name-only', {
      cwd: workspaceRoot,
    }).toString()
    return files.trim()
  } catch {
    return ''
  }
}

async function generateCommitMessage(
  input: string,
  mode: 'diff' | 'describe',
  apiKey: string,
  model: string,
  includeBody: boolean
): Promise<CommitResult> {
  const truncatedInput = input.length > 6000
    ? input.slice(0, 6000) + '\n\n[truncated]'
    : input

  const userMessage = `Mode: ${mode === 'diff' ? 'Git diff' : 'Plain English description'}
${!includeBody ? 'Generate subject line only — no body.' : 'Include body with bullet points.'}

Input:
${truncatedInput}`

  const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: userMessage },
      ],
      max_tokens: 512,
      temperature: 0.3,
    }),
  })

  if (!response.ok) {
    const error = await response.json() as { error?: { message?: string } }
    throw new Error(error.error?.message || 'API request failed')
  }

  const data = await response.json() as {
    choices: Array<{ message: { content: string } }>
  }
  const text = data.choices?.[0]?.message?.content || ''
  const clean = text.replace(/```json|```/g, '').trim()

  return JSON.parse(clean) as CommitResult
}

// ── FIX NEWLINES ──────────────────────────────────────────────
// The AI returns \n as literal backslash-n in JSON strings.
// This converts them to actual newline characters.
function fixNewlines(message: string): string {
  return message.replace(/\\n/g, '\n')
}

function insertIntoSCM(message: string) {
  const gitExtension = vscode.extensions.getExtension('vscode.git')
  if (!gitExtension) { return false }

  const git = gitExtension.exports.getAPI(1)
  if (!git || git.repositories.length === 0) { return false }

  git.repositories[0].inputBox.value = message
  return true
}

async function ensureApiKey(): Promise<string | null> {
  const config = getConfig()
  if (config.apiKey) { return config.apiKey }

  const action = await vscode.window.showWarningMessage(
    'Commit Gen needs a Groq API key to generate commit messages.',
    'Add API Key',
    'Get free key'
  )

  if (action === 'Get free key') {
    vscode.env.openExternal(vscode.Uri.parse('https://console.groq.com'))
    return null
  }

  if (action === 'Add API Key') {
    const key = await vscode.window.showInputBox({
      prompt: 'Enter your Groq API key',
      placeHolder: 'gsk_...',
      password: true,
      ignoreFocusOut: true,
    })

    if (key) {
      await vscode.workspace
        .getConfiguration('commitGen')
        .update('apiKey', key, vscode.ConfigurationTarget.Global)
      return key
    }
  }

  return null
}

// ── COMMANDS ──────────────────────────────────────────────────
async function generateFromDiff() {
  const workspaceFolders = vscode.workspace.workspaceFolders
  if (!workspaceFolders) {
    vscode.window.showErrorMessage('Commit Gen: No workspace folder open.')
    return
  }

  const workspaceRoot = workspaceFolders[0].uri.fsPath

  const stagedFiles = getStagedFiles(workspaceRoot)
  if (!stagedFiles) {
    await vscode.window.showWarningMessage(
      'No staged changes found. Stage your files first with git add.',
      'OK'
    )
    return
  }

  const apiKey = await ensureApiKey()
  if (!apiKey) { return }

  const config = getConfig()

  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: 'Commit Gen',
      cancellable: false,
    },
    async (progress) => {
      progress.report({ message: 'Reading staged changes...' })

      const diff = getStagedDiff(workspaceRoot)
      const input = diff || `Staged files:\n${stagedFiles}`

      progress.report({ message: 'Generating commit message...' })

      try {
        const result = await generateCommitMessage(
          input,
          'diff',
          apiKey,
          config.model,
          config.includeBody
        )

        progress.report({ message: 'Done!' })

        const edited = await vscode.window.showInputBox({
          prompt: 'Edit commit message if needed',
          value: result.fullMessage,
          ignoreFocusOut: true,
        })

        if (edited === undefined) { return }

        const finalMessage = fixNewlines(edited)

        if (config.autoInsert) {
          const inserted = insertIntoSCM(finalMessage)
          if (inserted) {
            vscode.window.showInformationMessage(
              '✓ Commit message inserted into Source Control'
            )
          } else {
            await vscode.env.clipboard.writeText(finalMessage)
            vscode.window.showInformationMessage(
              '✓ Commit message copied to clipboard (SCM not available)'
            )
          }
        } else {
          await vscode.env.clipboard.writeText(finalMessage)
          vscode.window.showInformationMessage(
            '✓ Commit message copied to clipboard'
          )
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Unknown error'
        vscode.window.showErrorMessage(`Commit Gen failed: ${message}`)
      }
    }
  )
}

async function generateFromDescription() {
  const apiKey = await ensureApiKey()
  if (!apiKey) { return }

  const description = await vscode.window.showInputBox({
    prompt: 'Describe what you changed',
    placeHolder: 'e.g. Fixed the dropdown not closing when clicking outside',
    ignoreFocusOut: true,
  })

  if (!description) { return }

  const config = getConfig()

  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: 'Commit Gen',
      cancellable: false,
    },
    async (progress) => {
      progress.report({ message: 'Generating commit message...' })

      try {
        const result = await generateCommitMessage(
          description,
          'describe',
          apiKey,
          config.model,
          config.includeBody
        )

        const edited = await vscode.window.showInputBox({
          prompt: 'Edit commit message if needed',
          value: result.fullMessage,
          ignoreFocusOut: true,
        })

        if (edited === undefined) { return }

        const finalMessage = fixNewlines(edited)

        if (config.autoInsert) {
          const inserted = insertIntoSCM(finalMessage)
          if (inserted) {
            vscode.window.showInformationMessage(
              '✓ Commit message inserted into Source Control'
            )
          } else {
            await vscode.env.clipboard.writeText(finalMessage)
            vscode.window.showInformationMessage(
              '✓ Commit message copied to clipboard'
            )
          }
        } else {
          await vscode.env.clipboard.writeText(finalMessage)
          vscode.window.showInformationMessage(
            '✓ Commit message copied to clipboard'
          )
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Unknown error'
        vscode.window.showErrorMessage(`Commit Gen failed: ${message}`)
      }
    }
  )
}

async function configure() {
  const config = getConfig()

  const key = await vscode.window.showInputBox({
    prompt: 'Enter your Groq API key',
    placeHolder: 'gsk_...',
    value: config.apiKey,
    password: true,
    ignoreFocusOut: true,
  })

  if (key !== undefined) {
    await vscode.workspace
      .getConfiguration('commitGen')
      .update('apiKey', key, vscode.ConfigurationTarget.Global)
    vscode.window.showInformationMessage('✓ Commit Gen: API key saved')
  }
}

// ── ACTIVATE ──────────────────────────────────────────────────
export function activate(context: vscode.ExtensionContext) {
  context.subscriptions.push(
    vscode.commands.registerCommand(
      'commit-gen.generateFromDiff',
      generateFromDiff
    ),
    vscode.commands.registerCommand(
      'commit-gen.generateFromDescription',
      generateFromDescription
    ),
    vscode.commands.registerCommand(
      'commit-gen.configure',
      configure
    )
  )

  console.log('Commit Gen is now active')
}

export function deactivate() {}