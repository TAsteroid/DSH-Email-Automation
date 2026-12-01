#!/usr/bin/env node
/**
 * 从 CHANGELOG.md 提取指定版本（例如 v0.4.0）的标题与正文，供 GitHub Actions 自动发版使用。
 *
 * 用法：
 *   node scripts/extract-release-notes.mjs v0.4.0 --out release-notes.md --title-out release-title.txt
 */

import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = dirname(here)

const args = process.argv.slice(2)
const rawTag = args[0]
if (!rawTag) {
  console.error('Usage: node scripts/extract-release-notes.mjs <tag> [--out <file>] [--title-out <file>]')
  process.exit(1)
}

const tag = rawTag.startsWith('v') ? rawTag : `v${rawTag}`
const version = tag.slice(1)

const getFlag = (flag) => {
  const index = args.indexOf(flag)
  return index >= 0 && index + 1 < args.length ? args[index + 1] : null
}

const pkg = JSON.parse(readFileSync(join(repoRoot, 'packages', 'dsh-mail-plugin', 'package.json'), 'utf8'))
if (pkg.version !== version) {
  console.error(`Tag ${tag} does not match packages/dsh-mail-plugin/package.json version ${pkg.version}`)
  process.exit(1)
}

const changelog = readFileSync(join(repoRoot, 'CHANGELOG.md'), 'utf8').replace(/\r\n/g, '\n')
const headerPattern = new RegExp(`^## (${tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\s+.*)?)$`, 'm')
const match = headerPattern.exec(changelog)

let title = tag
let body = `Release ${tag}`

if (match) {
  title = match[1].trim()
  const afterHeader = changelog.slice(match.index + match[0].length)
  const nextBoundary = afterHeader.search(/\n---\n|\n## /)
  body = (nextBoundary >= 0 ? afterHeader.slice(0, nextBoundary) : afterHeader).trim()
}

const outPath = getFlag('--out')
const titleOutPath = getFlag('--title-out')

if (outPath) writeFileSync(outPath, `${body}\n`, 'utf8')
if (titleOutPath) writeFileSync(titleOutPath, `${title}\n`, 'utf8')

console.log(`title: ${title}`)
console.log(`notes bytes: ${Buffer.byteLength(body, 'utf8')}`)
