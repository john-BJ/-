import path from 'node:path'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { currentDataRoot } from './host'

export const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
export const SERVER_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
export const PUBLIC_SAMPLE_DIR = path.resolve('public', 'samples')
export const env = {
  llmTimeoutSec: 120,
  ocrTimeoutSec: 25,
  feynmanTemplateVersion: process.env.FEYNMAN_TEMPLATE_VERSION?.trim() || 'feynman-tpl-2.0.0',
  pdfTemplateVersion: 'tpl-1.0.0',
  pdfRenderVersion: 'pdf-render-1.0.0',
}
export function ensureDirs(directory: string) {
  for (const name of ['', 'uploads', 'tasks', 'samples', 'pdf', 'audio', 'batches']) {
    fs.mkdirSync(path.join(directory, name), { recursive: true })
  }
}
export function getUploadDir(): string {
  return path.join(currentDataRoot(), 'uploads')
}
