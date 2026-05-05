import type { Plugin } from "@opencode-ai/plugin"
import { tool } from "@opencode-ai/plugin"
import { promises as fs } from "fs"
import path from "path"
import { glob } from "glob"

// Types
interface ObsidianVaultConfig {
  vaultPath: string
  excludedPaths: string[]
  maxReadLines: number
  allowedExtensions: string[]
}

// Helper to find vault
async function findVault(): Promise<string | null> {
  // Check common locations
  const candidates = [
    process.env.OBSIDIAN_VAULT_PATH,
    path.join(process.env.HOME || "", "Obsidian"),
    path.join(process.env.HOME || "", "Documents", "Obsidian"),
    path.join(process.cwd(), ".."),
  ]

  for (const p of candidates.filter(Boolean)) {
    try {
      const obsidianDir = path.join(p as string, ".obsidian")
      const stat = await fs.stat(obsidianDir)
      if (stat.isDirectory()) return p as string
    } catch {}
  }

  // Search parent directories for .obsidian folder
  let current = process.cwd()
  for (let i = 0; i < 5; i++) {
    const obsidianDir = path.join(current, ".obsidian")
    try {
      const stat = await fs.stat(obsidianDir)
      if (stat.isDirectory()) return current
    } catch {}
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }

  return null
}

// Plugin
export const ObsidianVaultPlugin: Plugin = async ({ project, client, $, directory, worktree }) => {
  const vaultPath = await findVault()

  if (!vaultPath) {
    await client.app.log({
      body: {
        service: "obsidian-vault",
        level: "warn",
        message: "No Obsidian vault found. Set OBSIDIAN_VAULT_PATH env variable.",
      },
    })
    return {}
  }

  const config: ObsidianVaultConfig = {
    vaultPath,
    excludedPaths: [".obsidian", ".trash", ".git", "node_modules"],
    maxReadLines: 500,
    allowedExtensions: [".md", ".canvas", ".excalidraw", ".txt"],
  }

  await client.app.log({
    body: {
      service: "obsidian-vault",
      level: "info",
      message: `Found Obsidian vault: ${vaultPath}`,
    },
  })

  // Helper: normalize path relative to vault
  const toVaultPath = (p: string): string => {
    if (path.isAbsolute(p)) return p
    return path.join(vaultPath, p)
  }

  // Helper: check if path is excluded
  const isExcluded = (p: string): boolean => {
    const rel = path.relative(vaultPath, p)
    return config.excludedPaths.some((ex) => rel.startsWith(ex) || rel.includes(`/${ex}/`))
  }

  return {
    // Custom tools for Obsidian vault
    tool: {
      obsidian_read: tool({
        description: "Read a note from the Obsidian vault. Returns the full content with line numbers.",
        args: {
          note_path: tool.schema.string({
            description: "Path to the note relative to vault root (e.g., 'Daily Notes/2024-01-15.md')",
          }),
          max_lines: tool.schema.number({
            description: "Maximum lines to read (default: 500)",
          }).optional(),
        },
        async execute(args) {
          const fullPath = toVaultPath(args.note_path)
          if (isExcluded(fullPath)) {
            return `Error: Access denied to ${args.note_path}`
          }

          try {
            const content = await fs.readFile(fullPath, "utf-8")
            const lines = content.split("\n")
            const maxLines = args.max_lines || config.maxReadLines
            const displayLines = lines.slice(0, maxLines)

            const numbered = displayLines.map((line, i) => `${i + 1}: ${line}`).join("\n")
            const suffix = lines.length > maxLines
              ? `\n\n... (${lines.length - maxLines} more lines, use max_lines to read further)`
              : ""

            return `# ${args.note_path} (${lines.length} lines)\n\n${numbered}${suffix}`
          } catch (error) {
            return `Error reading ${args.note_path}: ${(error as Error).message}`
          }
        },
      }),

      obsidian_write: tool({
        description: "Create a new note or completely replace an existing note in the Obsidian vault.",
        args: {
          note_path: tool.schema.string({
            description: "Path where to write the note (e.g., 'Projects/New Feature.md')",
          }),
          content: tool.schema.string({
            description: "Markdown content to write",
          }),
        },
        async execute(args) {
          const fullPath = toVaultPath(args.note_path)
          if (isExcluded(fullPath)) {
            return `Error: Cannot write to ${args.note_path}`
          }

          try {
            // Ensure directory exists
            const dir = path.dirname(fullPath)
            await fs.mkdir(dir, { recursive: true })

            await fs.writeFile(fullPath, args.content, "utf-8")
            const lines = args.content.split("\n").length
            return `Wrote ${lines} lines to ${args.note_path}`
          } catch (error) {
            return `Error writing ${args.note_path}: ${(error as Error).message}`
          }
        },
      }),

      obsidian_edit: tool({
        description: "Make targeted SEARCH/REPLACE edits to an Obsidian note. Provide exact text to find and replacement.",
        args: {
          note_path: tool.schema.string({
            description: "Path to the note to edit",
          }),
          search: tool.schema.string({
            description: "Exact text to search for in the note",
          }),
          replace: tool.schema.string({
            description: "Text to replace the search text with",
          }),
        },
        async execute(args) {
          const fullPath = toVaultPath(args.note_path)
          if (isExcluded(fullPath)) {
            return `Error: Cannot edit ${args.note_path}`
          }

          try {
            const content = await fs.readFile(fullPath, "utf-8")
            if (!content.includes(args.search)) {
              return `Search text not found in ${args.note_path}`
            }

            const newContent = content.replace(args.search, args.replace)
            await fs.writeFile(fullPath, newContent, "utf-8")
            return `Successfully edited ${args.note_path}`
          } catch (error) {
            return `Error editing ${args.note_path}: ${(error as Error).message}`
          }
        },
      }),

      obsidian_search: tool({
        description: "Search for notes in the Obsidian vault by name or content.",
        args: {
          query: tool.schema.string({
            description: "Search query (matches filenames and content)",
          }),
          max_results: tool.schema.number({
            description: "Maximum results to return (default: 20)",
          }).optional(),
        },
        async execute(args) {
          const query = args.query.toLowerCase()
          const maxResults = args.max_results || 20
          const results: Array<{ path: string; match: string }> = []

          try {
            const files = await glob("**/*.md", {
              cwd: vaultPath,
              ignore: config.excludedPaths.map((e) => `**/${e}/**`),
              nodir: true,
            })

            for (const file of files) {
              if (results.length >= maxResults) break

              const fullPath = path.join(vaultPath, file)

              // Check filename
              if (file.toLowerCase().includes(query)) {
                results.push({ path: file, match: "filename" })
                continue
              }

              // Check content
              try {
                const content = await fs.readFile(fullPath, "utf-8")
                if (content.toLowerCase().includes(query)) {
                  const lines = content.split("\n")
                  const matchLine = lines.find((l) => l.toLowerCase().includes(query)) || ""
                  results.push({ path: file, match: matchLine.substring(0, 100) })
                }
              } catch {}
            }

            if (results.length === 0) {
              return `No notes found matching: "${args.query}"`
            }

            const header = `Found ${results.length} note(s) for "${args.query}":\n`
            return header + results.map((r) => `- ${r.path} (${r.match})`).join("\n")
          } catch (error) {
            return `Error searching vault: ${(error as Error).message}`
          }
        },
      }),

      obsidian_list: tool({
        description: "List all notes in the Obsidian vault or in a specific folder.",
        args: {
          folder: tool.schema.string({
            description: "Folder to list (empty for vault root)",
          }).optional(),
        },
        async execute(args) {
          try {
            const folder = args.folder || ""
            const pattern = folder ? `${folder}/**/*.md` : "**/*.md"

            const files = await glob(pattern, {
              cwd: vaultPath,
              ignore: config.excludedPaths.map((e) => `**/${e}/**`),
              nodir: true,
            })

            if (files.length === 0) {
              return folder ? `No notes found in: ${folder}` : "Vault is empty"
            }

            const header = `Found ${files.length} note(s):\n`
            return header + files.slice(0, 100).map((f) => `- ${f}`).join("\n") +
              (files.length > 100 ? `\n... and ${files.length - 100} more` : "")
          } catch (error) {
            return `Error listing notes: ${(error as Error).message}`
          }
        },
      }),

      obsidian_append: tool({
        description: "Append content to the end of an existing Obsidian note.",
        args: {
          note_path: tool.schema.string({
            description: "Path to the note to append to",
          }),
          content: tool.schema.string({
            description: "Content to append",
          }),
        },
        async execute(args) {
          const fullPath = toVaultPath(args.note_path)
          if (isExcluded(fullPath)) {
            return `Error: Cannot append to ${args.note_path}`
          }

          try {
            const existing = await fs.readFile(fullPath, "utf-8")
            const separator = existing.endsWith("\n") ? "\n" : "\n\n"
            await fs.writeFile(fullPath, existing + separator + args.content, "utf-8")
            return `Appended to ${args.note_path}`
          } catch (error) {
            return `Error appending to ${args.note_path}: ${(error as Error).message}`
          }
        },
      }),

      obsidian_move: tool({
        description: "Move or rename an Obsidian note.",
        args: {
          old_path: tool.schema.string({
            description: "Current path of the note",
          }),
          new_path: tool.schema.string({
            description: "New path for the note",
          }),
        },
        async execute(args) {
          const oldPath = toVaultPath(args.old_path)
          const newPath = toVaultPath(args.new_path)

          if (isExcluded(oldPath) || isExcluded(newPath)) {
            return `Error: Cannot move to/from restricted path`
          }

          try {
            const dir = path.dirname(newPath)
            await fs.mkdir(dir, { recursive: true })
            await fs.rename(oldPath, newPath)
            return `Moved: ${args.old_path} -> ${args.new_path}`
          } catch (error) {
            return `Error moving note: ${(error as Error).message}`
          }
        },
      }),
    },

    // Hook: log when files are edited
    "file.edited": async ({ filePath }) => {
      if (filePath.startsWith(vaultPath)) {
        await client.app.log({
          body: {
            service: "obsidian-vault",
            level: "info",
            message: `File edited in vault: ${path.relative(vaultPath, filePath)}`,
          },
        })
      }
    },

    // Hook: add vault context to sessions
    "session.created": async ({ session }) => {
      await client.app.log({
        body: {
          service: "obsidian-vault",
          level: "info",
          message: `Session created: ${session.id} - Obsidian vault tools available`,
        },
      })
    },

    // Hook: inject vault info into system prompt
    "experimental.session.compacting": async (input, output) => {
      const relPath = path.relative(vaultPath, input.cwd)
      output.context.push(
        `## Obsidian Vault\nVault location: ${vaultPath}\nWorking directory relative to vault: ${relPath || "/"}\nUse obsidian_* tools to interact with the vault.`
      )
    },
  }
}
