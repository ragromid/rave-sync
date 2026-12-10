#!/usr/bin/env node
import { createInterface } from 'node:readline/promises';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractM3U8Links } from './extractor.js';
import { copyToClipboard } from './clipboard.js';

function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  return h > 0
    ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
    : `${m}:${String(s).padStart(2, '0')}`;
}

function printResult(result) {
  const dur = formatDuration(result.duration);
  console.log('');
  console.log(`Видео: ${result.title}${dur ? ` (${dur})` : ''}`);
  if (result.id) console.log(`ID:    ${result.id}`);
  console.log(`Найдено M3U8 потоков: ${result.streams.length}`);
  console.log('─'.repeat(72));

  result.streams.forEach((s, idx) => {
    const parts = [s.quality];
    if (s.width && s.height) parts.push(`${s.width}x${s.height}`);
    if (s.bitrateKbps) parts.push(`${s.bitrateKbps} kbps`);
    if (s.fps) parts.push(`${s.fps} fps`);
    if (s.segmentCount) parts.push(`${s.segmentCount} сегм.`);
    console.log(`[${idx + 1}] ${parts.join(' | ')}`);
    console.log(`    ${s.url}`);
  });

  console.log('─'.repeat(72));
}

function selectStreamByQuality(streams, qualityArg) {
  const wanted = String(qualityArg || '').trim().toLowerCase();
  if (!wanted) return null;

  if (wanted === 'master' || wanted === 'auto') {
    return streams.find((s) => s.type === 'master') || null;
  }

  const wantedNum = parseInt(wanted.replace(/p$/i, ''), 10);
  if (Number.isFinite(wantedNum)) {
    const exact = streams.find((s) => s.height === wantedNum);
    if (exact) return exact;
    const withHeight = streams.filter((s) => Number.isFinite(s.height));
    if (withHeight.length > 0) {
      return withHeight.reduce((best, cur) =>
        Math.abs(cur.height - wantedNum) < Math.abs(best.height - wantedNum) ? cur : best
      );
    }
  }

  return streams.find((s) => s.quality.toLowerCase().includes(wanted)) || null;
}

function parseCliArgs(argv) {
  const opts = {
    url: null,
    json: false,
    best: false,
    copy: false,
    quality: null,
    expandMaster: true,
    cookie: process.env.PH_COOKIE || '',
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '-b' || arg === '--best') {
      opts.best = true;
    } else if (arg === '-c' || arg === '--copy') {
      opts.copy = true;
    } else if (arg === '--no-expand') {
      opts.expandMaster = false;
    } else if (arg === '-q' || arg === '--quality') {
      opts.quality = argv[++i] || null;
    } else if (arg === '--cookie') {
      opts.cookie = argv[++i] || '';
    } else if (!arg.startsWith('-') && !opts.url) {
      opts.url = arg;
    }
  }

  return opts;
}

function printHelp() {
  console.log(`
PornHub -> M3U8 Link Converter

Использование:
  npm start                                      Интерактивный режим
  node src/cli.js                                Интерактивный режим
  node src/cli.js <URL>                          Вывести все доступные .m3u8 качества
  node src/cli.js <URL> -q 1080                  Вывести .m3u8 для 1080p (или ближайшее)
  node src/cli.js <URL> --best --copy            Вывести и скопировать .m3u8 лучшего качества
  node src/cli.js <URL> --json                   Вывести результат в JSON
  node src/cli.js <URL> --no-expand              Не раскрывать master.m3u8 на отдельные качества
  node src/cli.js <URL> --cookie "..."           Передать Cookie-заголовок (или задать env PH_COOKIE)
`.trim());
}

async function promptCopyLoop(rl, result) {
  while (true) {
    const answer = (
      await rl.question(
        `Номер качества для копирования (1-${result.streams.length}), "all" — все, Enter — пропустить: `
      )
    )
      .trim()
      .toLowerCase();

    if (!answer) return;

    if (answer === 'all') {
      const payload = result.streams.map((s) => `${s.quality}: ${s.url}`).join('\n');
      const ok = copyToClipboard(payload);
      console.log(
        ok ? 'Все ссылки скопированы в буфер обмена.' : 'Не удалось скопировать в буфер обмена.'
      );
      return;
    }

    const num = parseInt(answer, 10);
    if (Number.isFinite(num) && num >= 1 && num <= result.streams.length) {
      const chosen = result.streams[num - 1];
      const ok = copyToClipboard(chosen.url);
      console.log(
        ok
          ? `Скопировано в буфер (${chosen.quality}): ${chosen.url}`
          : `Не удалось скопировать в буфер. Ссылка:\n${chosen.url}`
      );
      return;
    }

    console.log(`Введите число от 1 до ${result.streams.length}, "all" или нажмите Enter.`);
  }
}

async function runInteractive(opts) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  console.log('PornHub -> M3U8 конвертер (введите "q" для выхода)');

  try {
    while (true) {
      const input = (await rl.question('\nВставь ссылку на видео: ')).trim();
      if (!input) continue;
      if (input.toLowerCase() === 'q' || input.toLowerCase() === 'exit') break;

      try {
        console.log('Извлекаю .m3u8 ссылки...');
        const result = await extractM3U8Links(input, {
          expandMaster: opts.expandMaster,
          cookie: opts.cookie,
        });
        printResult(result);
        await promptCopyLoop(rl, result);
      } catch (err) {
        console.error(`Ошибка: ${err?.message || err}`);
      }
    }
  } finally {
    rl.close();
  }
}

export async function main(argv = process.argv.slice(2)) {
  const opts = parseCliArgs(argv);

  if (opts.help) {
    printHelp();
    return;
  }

  if (!opts.url) {
    await runInteractive(opts);
    return;
  }

  try {
    const result = await extractM3U8Links(opts.url, {
      expandMaster: opts.expandMaster,
      cookie: opts.cookie,
    });

    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }

    if (opts.best || opts.quality) {
      const chosen = opts.best
        ? result.streams.find((s) => s.type !== 'master') || result.streams[0]
        : selectStreamByQuality(result.streams, opts.quality);

      if (!chosen) {
        console.error(`Качество "${opts.quality}" не найдено.`);
        process.exitCode = 1;
        return;
      }

      console.log(chosen.url);
      if (opts.copy) {
        const ok = copyToClipboard(chosen.url);
        if (ok) console.error(`Скопировано в буфер (${chosen.quality}).`);
      }
      return;
    }

    printResult(result);

    if (opts.copy && result.streams.length > 0) {
      const top = result.streams.find((s) => s.type !== 'master') || result.streams[0];
      const ok = copyToClipboard(top.url);
      console.log(
        ok
          ? `Скопировано лучшее качество (${top.quality}) в буфер обмена.`
          : 'Не удалось скопировать в буфер.'
      );
      return;
    }

    if (process.stdin.isTTY) {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try {
        await promptCopyLoop(rl, result);
      } finally {
        rl.close();
      }
    }
  } catch (err) {
    console.error(`Ошибка: ${err?.message || err}`);
    process.exitCode = 1;
  }
}

function isExecutedDirectly() {
  if (!process.argv[1]) return false;
  try {
    const current = realpathSync(fileURLToPath(import.meta.url));
    const entry = realpathSync(resolve(process.argv[1]));
    return process.platform === 'win32'
      ? current.toLowerCase() === entry.toLowerCase()
      : current === entry;
  } catch {
    return false;
  }
}

if (isExecutedDirectly()) {
  main();
}
