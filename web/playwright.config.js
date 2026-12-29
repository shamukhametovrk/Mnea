import { defineConfig } from '@playwright/test'
import {existsSync} from 'node:fs'
const chrome='C:/Program Files/Google/Chrome/Application/chrome.exe'
export default defineConfig({
  testDir:'tests',
  outputDir:'dist-test',
  use:{launchOptions:{executablePath:process.env.CHROME_PATH||(existsSync(chrome)?chrome:undefined)}},
  timeout:45000,
  workers:1,
})
