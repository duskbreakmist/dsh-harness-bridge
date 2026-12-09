import { lstat, realpath } from 'node:fs/promises'
import { isAbsolute, parse, relative, resolve } from 'node:path'

export class Refusal extends Error {}

export async function openDirectory(path) {
  if (typeof path !== 'string' || !isAbsolute(path)) {
    throw new Refusal('expected an absolute local directory')
  }
  const directory = resolve(path)
  if (directory.startsWith('\\') || directory === parse(directory).root) throw new Refusal('select a dedicated subdirectory')
  const info = await lstat(directory, { bigint: true })
  if (!info.isDirectory() || info.ino === 0n || relative(directory, await realpath(directory)) !== '') {
    throw new Refusal('expected a canonical local directory, without links')
  }
  return { directory, dev: info.dev, ino: info.ino }
}

export async function checkDirectory(reference) {
  const now = await openDirectory(reference.directory)
  if (now.dev !== reference.dev || now.ino !== reference.ino) throw new Refusal('directory changed')
}

export async function openQueue(experiment) {
  const queue = await openDirectory(experiment.directory + '.dsh-harness-queue')
  if (experiment.dev === queue.dev && experiment.ino === queue.ino) {
    throw new Refusal('queue and experiment must be distinct')
  }
  return queue
}
