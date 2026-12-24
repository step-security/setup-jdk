import * as core from '@actions/core';
import * as exec from '@actions/exec';
import * as fs from 'fs';
import * as httpm from '@actions/http-client';
import * as io from '@actions/io';
import * as path from 'path';
import * as tc from '@actions/tool-cache';
import * as util from './util';
import {ADOPTIUM_KEY_FINGERPRINT, ADOPTIUM_PUBLIC_KEY} from './adoptium-key';

const MAX_REDIRECTS = 5;

// The AdoptOpenJDK/Adoptium binary API answers with redirects:
//   api.adoptopenjdk.net -> api.adoptium.net -> github.com/<org>/<repo>/releases/download/<tag>/<file>
//   -> release-assets.githubusercontent.com (short-lived signed URL)
// The GitHub release URL is the one Adoptium publishes a detached `.sig` next to,
// so stop there and return it.
export function isGitHubReleaseAsset(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      parsed.protocol === 'https:' &&
      parsed.hostname === 'github.com' &&
      parsed.pathname.includes('/releases/download/')
    );
  } catch {
    return false;
  }
}

export async function resolveReleaseUrl(
  apiUrl: string,
  http: httpm.HttpClient = new httpm.HttpClient('setup-jdk', undefined, {
    allowRedirects: false,
    allowRetries: true,
    maxRetries: 3
  })
): Promise<string> {
  let current = apiUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (isGitHubReleaseAsset(current)) {
      return current;
    }
    const response = await http.head(current);
    const status = response.message.statusCode || 0;
    const location = response.message.headers['location'];
    response.message.resume();
    if (status < 300 || status > 399 || !location) {
      throw new Error(
        `Could not resolve a GitHub release URL for ${apiUrl}: '${current}' answered HTTP ${status} without a redirect.`
      );
    }
    current = new URL(location, current).toString();
  }
  throw new Error(
    `Could not resolve a GitHub release URL for ${apiUrl}: more than ${MAX_REDIRECTS} redirects.`
  );
}

// The Git-bundled gpg on Windows is MSYS2-based and expects POSIX paths.
export function toGpgPath(p: string): string {
  if (process.platform !== 'win32') return p;
  return p
    .replace(/\\/g, '/')
    .replace(/^([A-Za-z]):\//, (_, drive) => `/${drive.toLowerCase()}/`);
}

// `[GNUPG:] VALIDSIG <signing-key-fpr> ... <primary-key-fpr>` is printed only for a
// good signature. Accept it only when it chains to the pinned Adoptium key.
export function hasValidSignatureFrom(
  statusOutput: string,
  fingerprint: string
): boolean {
  const expected = fingerprint.toUpperCase();
  return statusOutput.split(/\r?\n/).some(line => {
    const parts = line.trim().split(/\s+/);
    if (parts[0] !== '[GNUPG:]' || parts[1] !== 'VALIDSIG') return false;
    const signingKey = (parts[2] || '').toUpperCase();
    const primaryKey = (parts[11] || '').toUpperCase();
    return signingKey === expected || primaryKey === expected;
  });
}

export async function isGpgAvailable(): Promise<boolean> {
  return Boolean(await io.which('gpg', false));
}

export async function verifyAdoptiumSignature(
  archivePath: string,
  signatureUrl: string
): Promise<void> {
  if (!(await isGpgAvailable())) {
    throw new Error(
      "Input 'verify-signature' is enabled, but gpg was not found on the runner."
    );
  }

  const signaturePath = await tc.downloadTool(signatureUrl);
  // macOS limits the gpg-agent socket path to 104 bytes, which RUNNER_TEMP can exceed.
  const tempRoot = process.platform === 'darwin' ? '/tmp' : util.getTempDir();
  const gpgHome = fs.mkdtempSync(path.join(tempRoot, 'setup-jdk-gpg-'));
  if (process.platform !== 'win32') {
    fs.chmodSync(gpgHome, 0o700);
  }

  try {
    const keyFile = path.join(gpgHome, 'adoptium.asc');
    fs.writeFileSync(keyFile, ADOPTIUM_PUBLIC_KEY, {encoding: 'utf-8'});

    await exec.exec(
      'gpg',
      [
        '--homedir',
        toGpgPath(gpgHome),
        '--batch',
        '--import',
        toGpgPath(keyFile)
      ],
      {silent: true}
    );

    let status = '';
    const exitCode = await exec.exec(
      'gpg',
      [
        '--homedir',
        toGpgPath(gpgHome),
        '--batch',
        '--status-fd',
        '1',
        '--verify',
        toGpgPath(signaturePath),
        toGpgPath(archivePath)
      ],
      {
        silent: true,
        ignoreReturnCode: true,
        listeners: {
          stdout: (data: Buffer) => {
            status += data.toString();
          }
        }
      }
    );

    if (
      exitCode !== 0 ||
      !hasValidSignatureFrom(status, ADOPTIUM_KEY_FINGERPRINT)
    ) {
      throw new Error(
        `Signature verification failed for ${signatureUrl}. The downloaded JDK is not signed by the Adoptium key ${ADOPTIUM_KEY_FINGERPRINT}.`
      );
    }
    core.info(
      `Verified the JDK signature against the Adoptium key ${ADOPTIUM_KEY_FINGERPRINT}.`
    );
  } finally {
    await io.rmRF(gpgHome);
    await io.rmRF(signaturePath);
  }
}
