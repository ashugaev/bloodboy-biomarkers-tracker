import { copyFileSync, mkdirSync } from 'node:fs'

mkdirSync('dist/data', { recursive: true })
copyFileSync('dist/index.html', 'dist/data/index.html')
