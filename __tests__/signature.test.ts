import * as httpm from '@actions/http-client';
import * as signature from '../src/signature';

const VALIDSIG_LINE = (fpr: string, primary: string) =>
  `[GNUPG:] VALIDSIG ${fpr} 2026-11-17 1795400000 0 4 0 1 10 00 ${primary}`;

const ADOPTIUM = '3B04D753C9050D9A5D343F39843C48A565F8F04B';

function fakeHttp(
  responses: Record<string, {status: number; location?: string}>
): httpm.HttpClient {
  const visited: string[] = [];
  const client = {
    visited,
    head: async (url: string) => {
      visited.push(url);
      const r = responses[url];
      if (!r) throw new Error(`unexpected request ${url}`);
      return {
        message: {
          statusCode: r.status,
          headers: r.location ? {location: r.location} : {},
          resume: () => undefined
        }
      };
    }
  };
  return (client as unknown) as httpm.HttpClient;
}

describe('isGitHubReleaseAsset', () => {
  it('accepts an https github.com release download URL', () => {
    expect(
      signature.isGitHubReleaseAsset(
        'https://github.com/adoptium/temurin17-binaries/releases/download/jdk-17.0.21.1%2B2/OpenJDK17U-jdk_x64_linux_hotspot_17.0.21.1_2.tar.gz'
      )
    ).toBe(true);
  });

  it.each([
    'http://github.com/adoptium/x/releases/download/t/f.tar.gz',
    'https://github.com.evil.example/adoptium/x/releases/download/t/f.tar.gz',
    'https://release-assets.githubusercontent.com/github-production-release-asset/1/2',
    'https://api.adoptium.net/v3/binary/latest/17/ga/linux/x64/jdk/hotspot/normal/eclipse',
    'not a url'
  ])('rejects %s', url => {
    expect(signature.isGitHubReleaseAsset(url)).toBe(false);
  });
});

describe('resolveReleaseUrl', () => {
  const api =
    'https://api.adoptopenjdk.net/v3/binary/latest/17/ga/linux/x64/jdk/hotspot/normal/adoptopenjdk';
  const adoptium =
    'https://api.adoptium.net/v3/binary/latest/17/ga/linux/x64/jdk/hotspot/normal/eclipse';
  const release =
    'https://github.com/adoptium/temurin17-binaries/releases/download/jdk-17.0.21.1%2B2/OpenJDK17U-jdk_x64_linux_hotspot_17.0.21.1_2.tar.gz';

  it('follows the API redirects and stops at the GitHub release asset', async () => {
    const http = fakeHttp({
      [api]: {status: 301, location: adoptium},
      [adoptium]: {status: 307, location: release}
    });
    await expect(signature.resolveReleaseUrl(api, http)).resolves.toBe(release);
    expect(((http as unknown) as {visited: string[]}).visited).toEqual([
      api,
      adoptium
    ]);
  });

  it('resolves relative Location headers', async () => {
    const http = fakeHttp({
      [api]: {status: 302, location: '/v3/binary/other'},
      'https://api.adoptopenjdk.net/v3/binary/other': {
        status: 307,
        location: release
      }
    });
    await expect(signature.resolveReleaseUrl(api, http)).resolves.toBe(release);
  });

  it('fails when the chain ends somewhere other than a GitHub release', async () => {
    const http = fakeHttp({
      [api]: {status: 307, location: 'https://example.com/jdk.tar.gz'},
      'https://example.com/jdk.tar.gz': {status: 200}
    });
    await expect(signature.resolveReleaseUrl(api, http)).rejects.toThrow(
      /HTTP 200 without a redirect/
    );
  });

  it('fails on a redirect loop', async () => {
    const http = fakeHttp({
      [api]: {status: 302, location: adoptium},
      [adoptium]: {status: 302, location: api}
    });
    await expect(signature.resolveReleaseUrl(api, http)).rejects.toThrow(
      /more than 5 redirects/
    );
  });
});

describe('hasValidSignatureFrom', () => {
  it('accepts VALIDSIG from the Adoptium primary key', () => {
    const status = `[GNUPG:] NEWSIG\n[GNUPG:] GOODSIG 843C48A565F8F04B Adoptium\n${VALIDSIG_LINE(
      ADOPTIUM,
      ADOPTIUM
    )}\n`;
    expect(signature.hasValidSignatureFrom(status, ADOPTIUM)).toBe(true);
  });

  it('accepts a subkey signature that chains to the Adoptium primary key', () => {
    const status = VALIDSIG_LINE(
      'AAAABBBBCCCCDDDDEEEEFFFF0000111122223333',
      ADOPTIUM
    );
    expect(signature.hasValidSignatureFrom(status, ADOPTIUM)).toBe(true);
  });

  it('rejects a good signature from a different key', () => {
    const other = '1111222233334444555566667777888899990000';
    expect(
      signature.hasValidSignatureFrom(VALIDSIG_LINE(other, other), ADOPTIUM)
    ).toBe(false);
  });

  it('rejects BADSIG and ERRSIG output', () => {
    const status =
      '[GNUPG:] BADSIG 843C48A565F8F04B Adoptium\n[GNUPG:] ERRSIG 843C48A565F8F04B 1 10 00 1795400000 9 -\n';
    expect(signature.hasValidSignatureFrom(status, ADOPTIUM)).toBe(false);
  });

  it('ignores a fingerprint that only appears in a non-status line', () => {
    expect(
      signature.hasValidSignatureFrom(`gpg: VALIDSIG ${ADOPTIUM}`, ADOPTIUM)
    ).toBe(false);
  });
});

describe('toGpgPath', () => {
  it('leaves paths unchanged off Windows', () => {
    if (process.platform === 'win32') return;
    expect(signature.toGpgPath('/tmp/a/b')).toBe('/tmp/a/b');
  });
});
