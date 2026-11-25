import { chmodSync, existsSync, statSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { generateKeyPair } from './keygen.ts';

export interface CliIo {
  out: (line: string) => void;
  err: (line: string) => void;
  cwd?: string;
  platform?: NodeJS.Platform;
}

const MAIN_HELP = `Usage: predyx <command> [options]

Commands:
  keygen    Create an Ed25519 API key pair for the Predyx partner bridge

Options:
  -h, --help    Show help (also: predyx <command> --help)
`;

const KEYGEN_HELP = `Usage: predyx keygen [--out <file>] [--force]

Creates a new Ed25519 key pair. The private key is written to a PEM file (owner read/write
only where the OS supports it); the public key is printed for the partner panel.

Options:
  -o, --out <file>   Where to write the private key (default: ./predyx-private.pem)
  -f, --force        Overwrite the file if it exists
  -h, --help         Show this help
`;

/** Runs the CLI; returns the process exit code. */
export function runCli(argv: string[], io: CliIo): number {
  const [command, ...rest] = argv;
  if (!command || command === '-h' || command === '--help' || command === 'help') {
    (command ? io.out : io.err)(MAIN_HELP);
    return command ? 0 : 1;
  }
  if (command === 'keygen') return keygen(rest, io);
  io.err(`predyx: unknown command "${command}"\n\n${MAIN_HELP}`);
  return 1;
}

function keygen(args: string[], io: CliIo): number {
  let out = './predyx-private.pem';
  let force = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '-h' || a === '--help') {
      io.out(KEYGEN_HELP);
      return 0;
    } else if (a === '-f' || a === '--force') force = true;
    else if (a === '-o' || a === '--out') {
      const v = args[++i];
      if (!v || v.startsWith('-')) {
        io.err('predyx keygen: --out needs a file name');
        return 1;
      }
      out = v;
    } else if (a.startsWith('--out=')) out = a.slice('--out='.length);
    else {
      io.err(`predyx keygen: unknown option "${a}"\n\n${KEYGEN_HELP}`);
      return 1;
    }
  }
  if (!out) {
    io.err('predyx keygen: --out needs a file name');
    return 1;
  }
  const file = resolve(io.cwd ?? process.cwd(), out);
  if (existsSync(file)) {
    if (statSync(file).isDirectory()) {
      io.err(`predyx keygen: ${file} is a directory; give a file name`);
      return 1;
    }
    if (!force) {
      io.err(`predyx keygen: ${file} already exists. Not overwriting a key; use --force to replace it.`);
      return 1;
    }
  }
  const { privateKeyPem, publicKey } = generateKeyPair();
  try {
    // 'wx' fails if the file appeared in the meantime; mode applies when the file is created.
    writeFileSync(file, privateKeyPem, { mode: 0o600, flag: force ? 'w' : 'wx' });
    // An overwritten file keeps its old mode: set it explicitly.
    chmodSync(file, 0o600);
  } catch (e) {
    io.err(`predyx keygen: could not write ${file}: ${(e as Error).message}`);
    return 1;
  }
  const windows = (io.platform ?? process.platform) === 'win32';
  io.out(`Private key written to ${file}${windows ? '' : ' (mode 0600)'}`);
  if (windows) {
    io.out('Windows does not use Unix file modes: restrict access to this file yourself (only the account that runs your server).');
  }
  io.out('');
  io.out('Public key (paste this into the partner panel when you add an API key):');
  io.out('');
  io.out(`  ${publicKey}`);
  io.out('');
  io.out('Next steps:');
  io.out('  1. Add the public key above in the partner panel. You get back a key id (pk_...) with its');
  io.out('     scopes (balances, markets, trade, resolve); list the server IPs that will use it.');
  io.out('  2. Keep the private key on your server only: never in a browser, never in git');
  io.out(`     (add ${out} to .gitignore), preferably in your secret store.`);
  io.out('  3. Configure the SDK:');
  io.out("       new PredyxClient({ keyId: 'pk_...', privateKey: readFileSync(process.env.PREDYX_PRIVATE_KEY_FILE, 'utf8') })");
  io.out('  4. Lost or leaked key: revoke it in the panel and run predyx keygen again.');
  return 0;
}
