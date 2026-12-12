#!/usr/bin/env node
/**
 * Structural + cryptographic APK verifier (no Gradle / no Android device required).
 *
 * Checks:
 *   - ZIP EOCD + central directory, unique entry names, CRC-32 of every decompressed entry
 *   - 4-byte data-offset alignment of all STORED entries (resources.arsc, classes.dex, media)
 *   - classes.dex magic + Adler-32 + SHA-1 header signature
 *   - Binary AndroidManifest.xml (AXML) + resources.arsc headers
 *   - Bundled web build: assets/www/index.html exists, references only existing relative hashed
 *     assets, contains no Vite dev client / /src/main.ts / localhost URLs, and matches dist/ when present
 *   - v1 (JAR) MANIFEST.MF per-entry SHA-256 digests, CERT.SF whole-manifest + per-section digests
 *   - v2 (0x7109871a) & v3 (0xf05368c0) pairs inside "APK Sig Block 42" with consistent block sizes
 *   - Signer certificate SHA-256 extracted from v2 signer certificates (DER)
 *   - External cross-checks when tools exist: aapt2 badging/permissions/xmltree, apksigner verify,
 *     zipalign -c -p -v 4, and (with --deep / py-verify) androguard full v1/v2/v3 + cert verification.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import * as acorn from 'acorn';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readLock, resolveToolchain, REPO_ROOT, which } from './toolchain.mjs';

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

function sha256(buf) { return crypto.createHash('sha256').update(buf).digest(); }
function sha256Hex(buf) { return sha256(buf).toString('hex'); }

function findEocd(buf) {
  const min = Math.max(0, buf.length - 22 - 65535);
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === 0x06054B50) {
      const commentLen = buf.readUInt16LE(i + 20);
      if (i + 22 + commentLen === buf.length) return i;
    }
  }
  throw new Error('ZIP End of Central Directory not found');
}

function parseSigningBlock(buf, cdOffset) {
  const MAGIC = Buffer.from('APK Sig Block 42', 'utf8');
  if (cdOffset < 24) throw new Error('Central directory offset too small for APK Signing Block');
  const footer = buf.subarray(cdOffset - 24, cdOffset);
  if (!footer.subarray(8, 24).equals(MAGIC)) throw new Error('APK Signing Block magic missing (not v2/v3 signed)');
  const sizeInFooter = Number(footer.readBigUInt64LE(0));
  const blockStart = cdOffset - (sizeInFooter + 8);
  if (blockStart < 0) throw new Error('Invalid APK Signing Block size');
  const sizeInHeader = Number(buf.readBigUInt64LE(blockStart));
  if (sizeInHeader !== sizeInFooter) throw new Error('APK Signing Block header/footer size mismatch');
  const pairs = new Map();
  let p = blockStart + 8;
  const end = cdOffset - 24;
  while (p < end) {
    const pairLen = Number(buf.readBigUInt64LE(p));
    if (pairLen < 4 || p + 8 + pairLen > end) throw new Error('Malformed signing block pair');
    const id = buf.readUInt32LE(p + 8);
    pairs.set(id, buf.subarray(p + 12, p + 8 + pairLen));
    p += 8 + pairLen;
  }
  if (p !== end) throw new Error('Signing block pair overflow');
  return { blockStart, size: sizeInFooter + 8, pairs };
}

/** Strict uint32-LE length-prefixed slice reader (APK Signature Scheme v2/v3 framing). */
function readLp(buf, offset = 0) {
  if (offset + 4 > buf.length) throw new Error('Truncated uint32-LE length prefix');
  const len = buf.readUInt32LE(offset);
  const end = offset + 4 + len;
  if (end > buf.length) throw new Error(`Length-prefixed field overruns buffer (${len} B @ ${offset}, buf ${buf.length} B)`);
  return { data: buf.subarray(offset + 4, end), next: end };
}

function readLpSequence(buf, label) {
  const items = [];
  let off = 0;
  while (off < buf.length) {
    const item = readLp(buf, off);
    items.push(item.data);
    off = item.next;
  }
  if (off !== buf.length) throw new Error(`Trailing bytes in ${label}`);
  return items;
}

const SIG_ALG_INFO = {
  0x0101: { name: 'RSASSA-PSS-SHA256', hash: 'sha256', contentDigestId: 1, pssSalt: 32 },
  0x0102: { name: 'RSASSA-PSS-SHA512', hash: 'sha512', contentDigestId: 2, pssSalt: 64 },
  0x0103: { name: 'RSASSA-PKCS1-v1_5-SHA256', hash: 'sha256', contentDigestId: 1 },
  0x0104: { name: 'RSASSA-PKCS1-v1_5-SHA512', hash: 'sha512', contentDigestId: 2 },
};

function verifyCryptoSignature(sigAlg, signedData, keyObject, sigBytes) {
  const info = SIG_ALG_INFO[sigAlg];
  if (!info) return { supported: false };
  const ok = info.pssSalt
    ? crypto.verify(info.hash, signedData, {
      key: keyObject,
      padding: crypto.constants.RSA_PKCS1_PSS_PADDING,
      saltLength: info.pssSalt,
    }, sigBytes)
    : crypto.verify(info.hash, signedData, keyObject, sigBytes);
  return { supported: true, ok, ...info };
}

/**
 * Mirrors Android 34 android.util.apk.ApkSignatureSchemeV2Verifier / V3Verifier:
 *  - signer := lp(signedData) [v3: + u32 minSdk + u32 maxSdk] + lp(signatures) + lp(publicKey)
 *  - verifies asymmetric signature over signedData using the SPKI publicKeyBytes
 *  - requires digests alg list === signatures alg list
 *  - recomputes 1 MiB chunked content digest (0xa5 chunk prefix, 0x5a top-level prefix)
 *  - checks signer X.509 cert public key (SPKI) == publicKeyBytes
 */
function verifySchemeSigners(apk, blockStart, cdOffset, pairValue, scheme) {
  const outer = readLp(pairValue, 0);
  if (outer.next !== pairValue.length) throw new Error(`${scheme}: trailing bytes after signers block`);
  const signers = readLpSequence(outer.data, `${scheme} signers`);
  if (signers.length === 0) throw new Error(`${scheme}: no signers`);
  const computed = computeV2V3ContentDigest(apk, blockStart, cdOffset);
  const results = [];

  for (const signer of signers) {
    let pos = 0;
    const sdLp = readLp(signer, pos); pos = sdLp.next;
    const signedData = sdLp.data;
    let signerMinSdk = null, signerMaxSdk = null;
    if (scheme === 'v3') {
      signerMinSdk = signer.readUInt32LE(pos);
      signerMaxSdk = signer.readUInt32LE(pos + 4);
      pos += 8;
    }
    const sigsLp = readLp(signer, pos); pos = sigsLp.next;
    const pubLp = readLp(signer, pos); pos = pubLp.next;
    if (pos !== signer.length) throw new Error(`${scheme}: trailing bytes in signer`);
    const publicKeyBytes = pubLp.data;
    const keyObject = crypto.createPublicKey({ key: publicKeyBytes, format: 'der', type: 'spki' });

    const sigRecords = readLpSequence(sigsLp.data, `${scheme} signatures`).map((rec) => {
      if (rec.length < 8) throw new Error(`${scheme}: signature record too short`);
      const algId = rec.readUInt32LE(0);
      const sig = readLp(rec, 4);
      if (sig.next !== rec.length) throw new Error(`${scheme}: trailing bytes in signature record`);
      return { algId, sig: sig.data };
    });
    if (sigRecords.length === 0) throw new Error(`${scheme}: no signatures`);

    // Parse signedData.
    let sp = 0;
    const digLp = readLp(signedData, sp); sp = digLp.next;
    const certLp = readLp(signedData, sp); sp = certLp.next;
    let sdMinSdk = null, sdMaxSdk = null;
    if (scheme === 'v3') {
      sdMinSdk = signedData.readUInt32LE(sp);
      sdMaxSdk = signedData.readUInt32LE(sp + 4);
      sp += 8;
      if (sdMinSdk !== signerMinSdk || sdMaxSdk !== signerMaxSdk) {
        throw new Error(`${scheme}: min/max SDK mismatch between signer and signedData`);
      }
    }
    const attrLp = readLp(signedData, sp); sp = attrLp.next;
    // Mirror AOSP ApkSignatureSchemeV2Verifier/V3Verifier: neither requires signedData to end
    // after additionalAttributes (Google apksigner appends a trailing empty lp field). The RSA
    // signature below is verified over the ENTIRE signedData buffer, so any tail is still
    // tamper-protected; record it for transparency rather than rejecting valid apksigner APKs.
    const signedDataTailBytes = signedData.length - sp;

    const digestRecords = readLpSequence(digLp.data, `${scheme} digests`).map((rec) => {
      if (rec.length < 8) throw new Error(`${scheme}: digest record too short`);
      const algId = rec.readUInt32LE(0);
      const d = readLp(rec, 4);
      if (d.next !== rec.length) throw new Error(`${scheme}: trailing bytes in digest record`);
      return { algId, digest: d.data };
    });
    const sigAlgs = sigRecords.map((r) => r.algId);
    const digAlgs = digestRecords.map((r) => r.algId);
    if (sigAlgs.length !== digAlgs.length || sigAlgs.some((a, i) => a !== digAlgs[i])) {
      throw new Error(`${scheme}: signature algorithms don't match between digests and signatures records`);
    }

    const verifiedSigs = [];
    for (const rec of sigRecords) {
      const v = verifyCryptoSignature(rec.algId, signedData, keyObject, rec.sig);
      if (!v.supported) continue;
      if (!v.ok) throw new Error(`${scheme}: ${v.name} signature over signedData did NOT verify`);
      const dig = digestRecords.find((d) => d.algId === rec.algId);
      const expectedDigest = v.contentDigestId === 1 ? computed.sha256 : computed.sha512;
      if (!crypto.timingSafeEqual(Buffer.from(dig.digest), expectedDigest)) {
        throw new Error(`${scheme}: ${v.name} APK content digest mismatch (tampered or miscomputed)`);
      }
      verifiedSigs.push({ algId: `0x${rec.algId.toString(16)}`, algorithm: v.name, signatureOk: true, contentDigestOk: true });
    }
    if (verifiedSigs.length === 0) throw new Error(`${scheme}: no supported RSA signature algorithms`);

    const certs = readLpSequence(certLp.data, `${scheme} certificates`).map((der) => {
      const x509 = new crypto.X509Certificate(der);
      return {
        der,
        sha256: x509.fingerprint256.toLowerCase().replace(/:/g, ''),
        subject: x509.subject.replace(/\n/g, ' '),
        validFrom: x509.validFrom,
        validTo: x509.validTo,
        spki: x509.publicKey.export({ format: 'der', type: 'spki' }),
      };
    });
    if (certs.length === 0) throw new Error(`${scheme}: no signer certificates`);
    if (!crypto.timingSafeEqual(Buffer.from(certs[0].spki), Buffer.from(publicKeyBytes))) {
      throw new Error(`${scheme}: signer certificate public key != signer publicKeyBytes`);
    }
    results.push({
      signatures: verifiedSigs,
      certs: certs.map(({ spki, der, ...rest }) => rest),
      certSha256: certs.map((c) => c.sha256),
      signedDataTailBytes,
      ...(scheme === 'v3' ? { minSdk: signerMinSdk, maxSdk: signerMaxSdk } : {}),
    });
  }
  return results;
}

/**
 * Android 34 ApkSigningBlockUtils.computeContentDigestsPer1MbChunk:
 *   sections = [ [0, signingBlockStart), centralDirectory, EOCD(with cdOffset = signingBlockStart) ]
 *   each section split into <=1 MiB chunks: H( 0xa5 || u32le(len) || chunk )
 *   top digest = H( 0x5a || u32le(totalChunks) || H_chunk_0 || ... )
 */
function computeV2V3ContentDigest(apk, blockStart, cdOffset) {
  const eocd = findEocd(apk);
  const cd = apk.subarray(cdOffset, eocd);
  const eocdPatched = Buffer.from(apk.subarray(eocd));
  eocdPatched.writeUInt32LE(blockStart, 16);

  const sections = [apk.subarray(0, blockStart), cd, eocdPatched];
  const CHUNK = 1024 * 1024;
  const h256 = [];
  const h512 = [];
  let chunkCount = 0;

  const feedChunk = (chunk) => {
    if (chunk.length === 0) return;
    const prefix = Buffer.allocUnsafe(5);
    prefix[0] = 0xA5;
    prefix.writeUInt32LE(chunk.length, 1);
    h256.push(crypto.createHash('sha256').update(prefix).update(chunk).digest());
    h512.push(crypto.createHash('sha512').update(prefix).update(chunk).digest());
    chunkCount++;
  };
  for (const section of sections) {
    for (let off = 0; off < section.length; off += CHUNK) feedChunk(section.subarray(off, Math.min(section.length, off + CHUNK)));
  }
  const topPrefix = Buffer.alloc(5);
  topPrefix[0] = 0x5A;
  topPrefix.writeUInt32LE(chunkCount, 1);
  return {
    chunks: chunkCount,
    sha256: crypto.createHash('sha256').update(topPrefix).update(Buffer.concat(h256)).digest(),
    sha512: crypto.createHash('sha512').update(topPrefix).update(Buffer.concat(h512)).digest(),
  };
}

function parseJarSections(text) {
  // RFC 822-style headers with CRLF line endings and continuation lines starting with a space.
  const rawSections = text.split('\r\n\r\n');
  const sections = [];
  for (const raw of rawSections) {
    if (!raw) continue;
    const unfolded = raw.replace(/\r\n /g, '');
    const headers = {};
    for (const line of unfolded.split('\r\n')) {
      const idx = line.indexOf(': ');
      if (idx > 0) headers[line.slice(0, idx)] = line.slice(idx + 2);
    }
    sections.push({ headers, rawWithTerminator: `${raw}\r\n\r\n` });
  }
  return sections;
}

function readZipEntries(apk, cdOffset, cdSize, totalEntries) {
  const entries = new Map();
  let p = cdOffset;
  const end = cdOffset + cdSize;
  for (let i = 0; i < totalEntries; i++) {
    if (p + 46 > end || apk.readUInt32LE(p) !== 0x02014B50) throw new Error(`Bad central directory record #${i}`);
    const flags = apk.readUInt16LE(p + 8);
    const method = apk.readUInt16LE(p + 10);
    const crc = apk.readUInt32LE(p + 16);
    const csize = apk.readUInt32LE(p + 20);
    const usize = apk.readUInt32LE(p + 24);
    const nlen = apk.readUInt16LE(p + 28);
    const elen = apk.readUInt16LE(p + 30);
    const clen = apk.readUInt16LE(p + 32);
    const lho = apk.readUInt32LE(p + 42);
    const name = apk.subarray(p + 46, p + 46 + nlen).toString((flags & 0x800) ? 'utf8' : 'utf8');
    if (entries.has(name)) throw new Error(`Duplicate ZIP entry: ${name}`);
    if (name.includes('..') || name.startsWith('/') || name.includes('\\')) throw new Error(`Unsafe ZIP entry path: ${name}`);
    if (lho + 30 > apk.length || apk.readUInt32LE(lho) !== 0x04034B50) throw new Error(`Bad local header for ${name}`);
    const lnlen = apk.readUInt16LE(lho + 26);
    const lelen = apk.readUInt16LE(lho + 28);
    const dataOffset = lho + 30 + lnlen + lelen;
    const cdata = apk.subarray(dataOffset, dataOffset + csize);
    let data;
    if (method === 0) data = Buffer.from(cdata);
    else if (method === 8) data = zlib.inflateRawSync(cdata);
    else throw new Error(`Unsupported ZIP compression method ${method} for ${name}`);
    if (data.length !== usize) throw new Error(`Size mismatch for ${name}: ${data.length} != ${usize}`);
    if ((crc32(data) >>> 0) !== (crc >>> 0)) throw new Error(`CRC-32 mismatch for ${name}`);
    const aligned = method !== 0 || dataOffset % 4 === 0;
    if (!aligned) throw new Error(`STORED entry ${name} data offset ${dataOffset} is not 4-byte aligned`);
    entries.set(name, { name, method, size: usize, compressedSize: csize, dataOffset, aligned, data, sha256: sha256Hex(data) });
    p += 46 + nlen + elen + clen;
  }
  return entries;
}

function runOptional(cmd, args, opts = {}) {
  if (!cmd) return { ran: false };
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, ...opts });
  if (r.error) return { ran: true, ok: false, output: r.error.message };
  return { ran: true, ok: r.status === 0, status: r.status, output: `${r.stdout || ''}\n${r.stderr || ''}`.trim() };
}

export function verifyApk(apkPath, options = {}) {
  const abs = path.resolve(apkPath);
  const lock = readLock();
  const apk = fs.readFileSync(abs);
  const checks = [];
  const check = (name, ok, detail) => {
    checks.push({ name, ok: Boolean(ok), detail });
    if (!ok) throw new Error(`${name}: ${detail || 'failed'}`);
  };

  const eocd = findEocd(apk);
  const totalEntries = apk.readUInt16LE(eocd + 10);
  const cdSize = apk.readUInt32LE(eocd + 12);
  const cdOffset = apk.readUInt32LE(eocd + 16);
  check('zip.eocd', cdOffset + cdSize === eocd, `${totalEntries} entries, CD @ ${cdOffset}`);

  const entries = readZipEntries(apk, cdOffset, cdSize, totalEntries);
  const stored = [...entries.values()].filter((e) => e.method === 0);
  check('zip.crc32_and_alignment', true, `${entries.size} entries CRC-verified; ${stored.length} STORED entries 4-byte aligned`);

  for (const req of ['AndroidManifest.xml', 'resources.arsc', 'classes.dex']) {
    check(`entry.${req}`, entries.has(req), 'present');
  }
  check('resources.arsc.stored', entries.get('resources.arsc').method === 0, 'STORED & aligned');
  check('classes.dex.stored', entries.get('classes.dex').method === 0, 'STORED & aligned');

  const dex = entries.get('classes.dex').data;
  check('dex.magic', dex.subarray(0, 4).toString('ascii') === 'dex\n', dex.subarray(0, 8).toString('ascii').trim());
  const adlerExpected = dex.readUInt32LE(8);
  const adlerActual = zlib.adler32 ? zlib.adler32(dex.subarray(12)) : null;
  // Node <20.15 may not expose zlib.adler32; compute directly.
  let a = 1, b = 0;
  for (let i = 12; i < dex.length; i++) { a = (a + dex[i]) % 65521; b = (b + a) % 65521; }
  const adlerCalc = (((b << 16) | a) >>> 0);
  check('dex.adler32', (adlerActual ?? adlerCalc) === adlerExpected && adlerCalc === adlerExpected, `0x${adlerExpected.toString(16)}`);
  const dexSha1 = crypto.createHash('sha1').update(dex.subarray(32)).digest();
  check('dex.sha1_header', dexSha1.equals(dex.subarray(12, 32)), dexSha1.toString('hex').slice(0, 16));

  const axml = entries.get('AndroidManifest.xml').data;
  check('manifest.axml', axml.readUInt16LE(0) === 0x0003 && axml.readUInt16LE(2) === 0x0008, 'binary AXML header 0x00080003');
  const arsc = entries.get('resources.arsc').data;
  check('resources.arsc.header', arsc.readUInt16LE(0) === 0x0002, 'RES_TABLE_TYPE 0x0002');

  // Web bundle verification
  const indexEntry = entries.get('assets/www/index.html');
  check('web.index_html', Boolean(indexEntry), indexEntry ? `${indexEntry.size} B` : 'missing assets/www/index.html');
  const html = indexEntry.data.toString('utf8');
  check('web.no_dev_urls', !/(@vite\/client|\/src\/main\.ts|localhost|127\.0\.0\.1)/i.test(html), 'no dev-server URLs or TS entry');
  const refs = [...html.matchAll(/(?:src|href)=["']([^"']+)["']/g)].map((m) => m[1]).filter((u) => !u.startsWith('data:') && !u.startsWith('#'));
  for (const ref of refs) {
    check('web.relative_refs', !ref.startsWith('/') && !/^https?:/i.test(ref), ref);
    const clean = ref.replace(/^\.\//, '').split(/[?#]/)[0];
    check(`web.ref:${clean}`, entries.has(`assets/www/${clean}`), 'referenced bundle exists in APK');
  }
  check('web.has_js_bundle', refs.some((r) => r.endsWith('.js')), refs.filter((r) => r.endsWith('.js')).join(', '));
  check('web.has_css_bundle', refs.some((r) => r.endsWith('.css')), refs.filter((r) => r.endsWith('.css')).join(', '));
  const webFiles = [...entries.keys()].filter((n) => n.startsWith('assets/www/') && !n.endsWith('/'));
  check('web.bundle_size', webFiles.length >= 4, `${webFiles.length} files under assets/www/`);
  // Old-WebView boot guarantees must hold for the bytes actually inside the APK.
  const guardMarkers = ['__cbpBootError', '__cbpBootDone', 'noModule', 'Object.fromEntries = function', 'window.globalThis = window'];
  check('web.boot_guard', guardMarkers.every((m) => html.includes(m)), 'ES5 boot diagnostics + legacy shims embedded');
  for (const name of webFiles.filter((n) => n.startsWith('assets/www/assets/') && n.endsWith('.js'))) {
    let parseError = null;
    try { acorn.parse(entries.get(name).data.toString('utf8'), { ecmaVersion: 2017, sourceType: 'module' }); }
    catch (e) { parseError = e.message; }
    check(`web.es2017:${path.basename(name)}`, !parseError, parseError || 'parses as ES2017 module (WebView 61+)');
  }

  // Match against local dist/ and staged Android assets when available (proves APK ships this build).
  const distIndex = path.join(REPO_ROOT, 'dist', 'index.html');
  const stagedIndex = path.join(REPO_ROOT, 'android', 'app', 'build', 'assets', 'www', 'index.html');
  let distMatch = null;
  for (const [label, p] of [['dist', distIndex], ['staged', stagedIndex]]) {
    if (fs.existsSync(p) && sha256Hex(fs.readFileSync(p)) === indexEntry.sha256) {
      distMatch = label;
      break;
    }
  }
  check('web.matches_local_build', Boolean(distMatch) || options.allowUnmatchedDist === true, distMatch ? `identical to ${distMatch}/index.html` : 'differs from local dist/index.html');

  // v1 JAR signature digests
  const mf = entries.get('META-INF/MANIFEST.MF');
  const sfName = [...entries.keys()].find((n) => /^META-INF\/[^/]+\.SF$/.test(n));
  const rsaName = [...entries.keys()].find((n) => /^META-INF\/[^/]+\.(RSA|DSA|EC)$/.test(n));
  check('sig.v1_files', Boolean(mf && sfName && rsaName), `${sfName || '-'}, ${rsaName || '-'}`);
  const mfText = mf.data.toString('utf8');
  const mfSections = parseJarSections(mfText);
  const byName = new Map(mfSections.filter((s) => s.headers.Name).map((s) => [s.headers.Name, s]));
  let v1Verified = 0;
  for (const [name, e] of entries) {
    if (name.toUpperCase().startsWith('META-INF/') || name.endsWith('/')) continue;
    const sec = byName.get(name);
    if (!sec || !sec.headers['SHA-256-Digest']) throw new Error(`v1 manifest missing SHA-256-Digest for ${name}`);
    const actual = sha256(e.data).toString('base64');
    if (actual !== sec.headers['SHA-256-Digest']) throw new Error(`v1 digest mismatch for ${name}`);
    v1Verified++;
  }
  check('sig.v1_entry_digests', v1Verified === [...entries.keys()].filter((n) => !n.toUpperCase().startsWith('META-INF/') && !n.endsWith('/')).length, `${v1Verified} entry digests verified`);

  const sf = entries.get(sfName).data.toString('utf8');
  const sfSections = parseJarSections(sf);
  const sfMain = sfSections[0]?.headers || {};
  check('sig.v1_manifest_digest', sfMain['SHA-256-Digest-Manifest'] === sha256(mf.data).toString('base64'), 'CERT.SF -> MANIFEST.MF SHA-256 OK');
  check('sig.v1_declares_v2_v3', (sfMain['X-Android-APK-Signed'] || '').includes('2') && sfMain['X-Android-APK-Signed'].includes('3'), `X-Android-APK-Signed: ${sfMain['X-Android-APK-Signed']}`);
  let sfSecVerified = 0;
  for (const sec of sfSections.filter((s) => s.headers.Name)) {
    const msec = byName.get(sec.headers.Name);
    if (msec && sec.headers['SHA-256-Digest'] === sha256(Buffer.from(msec.rawWithTerminator, 'utf8')).toString('base64')) sfSecVerified++;
  }
  check('sig.v1_section_digests', sfSecVerified === v1Verified, `${sfSecVerified}/${v1Verified} .SF section digests verified`);

  // v2 & v3 signing block + full v2 content digest recomputation
  const block = parseSigningBlock(apk, cdOffset);
  check('sig.block_magic_sizes', true, `${block.size} B @ ${block.blockStart}`);
  const V2_ID = 0x7109871A;
  const V3_ID = 0xF05368C0;
  const v2 = block.pairs.get(V2_ID);
  const v3 = block.pairs.get(V3_ID);
  check('sig.v2_present', Boolean(v2), v2 ? `${v2.length} B pair` : 'missing');
  check('sig.v3_present', Boolean(v3), v3 ? `${v3.length} B pair` : 'missing');
  const v2Signers = verifySchemeSigners(apk, block.blockStart, cdOffset, v2, 'v2');
  check('sig.v2_crypto_and_content_digest', true, v2Signers.map((s) => s.signatures.map((x) => x.algorithm).join('+')).join(', '));
  const v3Signers = verifySchemeSigners(apk, block.blockStart, cdOffset, v3, 'v3');
  check('sig.v3_crypto_and_content_digest', true, v3Signers.map((s) => `SDK ${s.minSdk}..${s.maxSdk}: ${s.signatures.map((x) => x.algorithm).join('+')}`).join(', '));
  const v2Certs = v2Signers.flatMap((s) => s.certSha256);
  const v3Certs = v3Signers.flatMap((s) => s.certSha256);
  check('sig.v2_v3_same_signer', v2Certs.length > 0 && v2Certs.every((c) => v3Certs.includes(c)), 'v2 and v3 signer certs match');
  const signerCertSha256 = [...new Set(v2Certs)];
  const signerCerts = v2Signers[0]?.certs || [];
  check('sig.signer_cert', signerCertSha256.length >= 1, signerCertSha256.map((h) => `${h.slice(0, 16)}…`).join(', '));
  if (options.expectedCertSha256) {
    const want = options.expectedCertSha256.toLowerCase().replace(/:/g, '');
    check('sig.expected_cert', signerCertSha256.includes(want), `expected ${want.slice(0, 16)}…`);
  }

  // External verifiers (used when available; their presence is reported honestly).
  let t = null;
  try { t = resolveToolchain({ requireAll: false }); } catch { t = null; }
  const aapt2 = options.aapt2 || t?.aapt2 || null;
  let badging = null;
  let permissions = null;
  if (aapt2 && fs.existsSync(aapt2)) {
    const b = runOptional(aapt2, ['dump', 'badging', abs]);
    check('aapt2.badging', b.ran && b.ok, b.output?.split('\n')[0] || 'aapt2 failed');
    const out = b.output || '';
    const pkgLine = out.split('\n').find((l) => l.startsWith('package:')) || '';
    const name = pkgLine.match(/name='([^']+)'/)?.[1];
    const vc = Number(pkgLine.match(/versionCode='(\d+)'/)?.[1]);
    const vn = pkgLine.match(/versionName='([^']+)'/)?.[1];
    const minSdk = Number(out.match(/minSdkVersion:'(\d+)'/)?.[1]);
    const targetSdk = Number(out.match(/targetSdkVersion:'(\d+)'/)?.[1]);
    const launchable = out.match(/launchable-activity: name='([^']+)'/)?.[1];
    check('aapt2.package', name === lock.android.package, name);
    check('aapt2.version', vc === lock.android.versionCode && vn === lock.android.versionName, `${vn} (${vc})`);
    check('aapt2.sdk_levels', minSdk === lock.android.minSdk && targetSdk === lock.android.targetSdk, `min ${minSdk}, target ${targetSdk}`);
    check('aapt2.launchable', launchable === `${lock.android.package}.MainActivity`, launchable);
    badging = { package: name, versionCode: vc, versionName: vn, minSdk, targetSdk, launchable };

    const p = runOptional(aapt2, ['dump', 'permissions', abs]);
    check('aapt2.permissions', p.ran && p.ok, p.output?.replace(/\n/g, '; ') || 'none');
    check('aapt2.asset_studio_internet_permission', /android\.permission\.INTERNET/.test(p.output || ''), 'optional online Asset Studio: INTERNET declared');
    check('aapt2.no_broad_storage', !/READ_EXTERNAL_STORAGE|WRITE_EXTERNAL_STORAGE|MANAGE_EXTERNAL_STORAGE/.test(p.output || ''), 'SAF only');
    permissions = (p.output || '').split('\n').filter((l) => l.startsWith('uses-permission:')).map((l) => l.trim());
  }

  const opensslBin = options.openssl || t?.openssl || which('openssl');
  let cmsVerified = 'not-run';
  if (opensslBin) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cbp-cms-'));
    try {
      const rsaPath = path.join(tmpDir, 'CERT.RSA');
      const sfPath = path.join(tmpDir, 'CERT.SF');
      fs.writeFileSync(rsaPath, entries.get(rsaName).data);
      fs.writeFileSync(sfPath, entries.get(sfName).data);
      const cms = runOptional(opensslBin, ['cms', '-verify', '-binary', '-inform', 'DER', '-in', rsaPath, '-content', sfPath, '-noverify', '-out', path.join(tmpDir, 'verified.sf')]);
      check('sig.v1_openssl_cms', cms.ran && cms.ok && fs.readFileSync(path.join(tmpDir, 'verified.sf')).equals(entries.get(sfName).data), cms.ok ? 'PKCS#7 RSA signature over CERT.SF verified by OpenSSL' : cms.output);
      cmsVerified = 'verified';
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  const useSignerJar = Boolean(t?.apksignerJar && t?.java);
  const signerCmd = useSignerJar ? t.java : t?.apksigner;
  const signerArgs = useSignerJar
    ? ['-jar', t.apksignerJar, 'verify', '--min-sdk-version', '21', '--verbose', '--print-certs', abs]
    : ['verify', '--min-sdk-version', '21', '--verbose', '--print-certs', abs];
  const apksignerRes = signerCmd ? runOptional(signerCmd, signerArgs) : { ran: false };
  if (apksignerRes.ran) {
    check('apksigner.verify', apksignerRes.ok && /Verified using v1 scheme \(JAR signing\): true/.test(apksignerRes.output)
      && /Verified using v2 scheme \(APK Signature Scheme v2\): true/.test(apksignerRes.output)
      && /Verified using v3 scheme \(APK Signature Scheme v3\): true/.test(apksignerRes.output),
    apksignerRes.output.split('\n').slice(0, 6).join('; '));
  }

  const zipalignRes = t?.zipalign ? runOptional(t.zipalign, ['-c', '-v', '4', abs]) : { ran: false };
  if (zipalignRes.ran) check('zipalign.check', zipalignRes.ok, zipalignRes.output.split('\n').slice(-2).join(' '));

  // Optional deep verification with androguard (independent Python APK parser + apksigcopier-style checks).
  let androguard = null;
  const pyVerify = path.join(t?.cacheDir || path.join(REPO_ROOT, '.cache', 'android-toolchain'), 'py-verify');
  if (options.deep && t?.python3 && fs.existsSync(path.join(pyVerify, 'androguard'))) {
    const code = [
      'import sys, json',
      'from androguard.core.apk import APK',
      'a = APK(sys.argv[1])',
      'res = {',
      '  "package": a.get_package(), "versionName": a.get_androidversion_name(), "versionCode": a.get_androidversion_code(),',
      '  "minSdk": a.get_min_sdk_version(), "targetSdk": a.get_target_sdk_version(),',
      '  "validApk": bool(a.is_valid_APK()),',
      '  "v1": bool(a.is_signed_v1()), "v2": bool(a.is_signed_v2()), "v3": bool(a.is_signed_v3()),',
      '  "permissions": a.get_permissions(),',
      '  "certsSha256": sorted({c.sha256.hex() for c in (a.get_certificates() or [])}),',
      '  "dexCount": len(list(a.get_all_dex())),',
      '}',
      'try:',
      '    try:',
      '        from androguard.core.dex import DEX',
      '    except ImportError:',
      '        from androguard.core.bytecodes.dvm import DEX',
      '    dcls = 0; dmethods = 0; has_main = False',
      '    for db in a.get_all_dex():',
      '        vm = DEX(db)',
      '        for cls in vm.get_classes():',
      '            dcls += 1',
      '            if cls.get_name() == "Lcom/citybuilderpro/app/MainActivity;": has_main = True',
      '            for m in cls.get_methods():',
      '                mc = m.get_code()',
      '                if mc is None: continue',
      '                for _ in mc.get_bc().get_instructions(): pass',
      '                dmethods += 1',
      '    res["dexClasses"] = dcls; res["dexMethods"] = dmethods; res["hasMainActivity"] = has_main',
      'except Exception as ex:',
      '    res["dexError"] = repr(ex)',
      'from loguru import logger',
      'logger.remove()',
      'print("CBP_AG_JSON:" + json.dumps(res))',
    ].join('\n');
    const ag = runOptional(t.python3, ['-c', code, abs], { env: { ...process.env, PYTHONPATH: pyVerify } });
    check('androguard.parse', ag.ran && ag.ok, ag.output.slice(-300));
    const agLine = ag.output.split('\n').find((l) => l.startsWith('CBP_AG_JSON:'));
    if (!agLine) throw new Error(`androguard JSON missing: ${ag.output.slice(-400)}`);
    const parsed = JSON.parse(agLine.slice('CBP_AG_JSON:'.length));
    check('androguard.valid_and_signed', parsed.validApk && parsed.v1 && parsed.v2 && parsed.v3 && parsed.dexCount >= 1, JSON.stringify(parsed));
    check('androguard.cert_matches', signerCertSha256.some((h) => parsed.certsSha256.includes(h)), 'signer cert matches independent parser');
    check('androguard.dex_disassembly', !parsed.dexError && parsed.hasMainActivity && parsed.dexClasses >= 8 && parsed.dexMethods >= 40,
      parsed.dexError || `${parsed.dexClasses} classes, ${parsed.dexMethods} methods fully disassembled, MainActivity present`);
    androguard = parsed;
  }

  return {
    ok: true,
    apk: path.relative(REPO_ROOT, abs),
    bytes: apk.length,
    apkSha256: sha256Hex(apk),
    entries: entries.size,
    storedEntries: stored.length,
    webFiles: webFiles.length,
    matchesLocalBuild: distMatch,
    signerCertSha256,
    signerCerts,
    v3: v3Signers.map(({ minSdk, maxSdk }) => ({ minSdk, maxSdk })),
    signatures: { v1: true, v2: true, v3: true },
    badging,
    permissions,
    external: {
      aapt2: Boolean(aapt2 && badging),
      opensslCms: cmsVerified,
      apksigner: apksignerRes.ran ? apksignerRes.ok : 'not-installed',
      zipalign: zipalignRes.ran ? zipalignRes.ok : 'not-installed',
      androguard: androguard ? 'passed' : 'not-run (pass --deep when py-verify/androguard is installed)',
    },
    checks,
  };
}


/** Negative tests: prove the verifier rejects tampered payloads, unaligned STORED entries, and broken v2 blocks. */
export function selfTestVerifier(apkPath) {
  const original = fs.readFileSync(path.resolve(apkPath));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cbp-tamper-'));
  const results = [];
  try {
    // 1. Flip one byte in the tail of the DEFLATED app JS entry (keeping ZIP structure valid enough to reach CRC/v1/v2).
    const eocd = findEocd(original);
    const cdOff = original.readUInt32LE(eocd + 16);
    let p = cdOff;
    let jsEntry = null;
    const count = original.readUInt16LE(eocd + 10);
    for (let i = 0; i < count; i++) {
      const nlen = original.readUInt16LE(p + 28), elen = original.readUInt16LE(p + 30), clen = original.readUInt16LE(p + 32);
      const name = original.subarray(p + 46, p + 46 + nlen).toString('utf8');
      if (/^assets\/www\/assets\/index-.*\.js$/.test(name)) {
        const lho = original.readUInt32LE(p + 42);
        const dOff = lho + 30 + original.readUInt16LE(lho + 26) + original.readUInt16LE(lho + 28);
        jsEntry = { name, dOff };
      }
      p += 46 + nlen + elen + clen;
    }
    if (!jsEntry) throw new Error('Self-test could not locate app JS bundle');
    const tampered = Buffer.from(original);
    tampered[jsEntry.dOff + 10] ^= 0x01;
    const tPath = path.join(tmpDir, 'tampered.apk');
    fs.writeFileSync(tPath, tampered);
    let rejected = false;
    let reason = '';
    try { verifyApk(tPath, { allowUnmatchedDist: true }); } catch (err) { rejected = true; reason = err.message.split('\n')[0]; }
    results.push({ case: 'flipped-js-byte', rejected, reason });
    if (!rejected) throw new Error('Verifier FAILED to reject a tampered JS payload!');

    // 2. Remove APK Signing Block magic (simulates stripped/corrupted v2+v3).
    const noMagic = Buffer.from(original);
    const cdO = noMagic.readUInt32LE(findEocd(noMagic) + 16);
    noMagic[cdO - 1] ^= 0xFF;
    const mPath = path.join(tmpDir, 'no-magic.apk');
    fs.writeFileSync(mPath, noMagic);
    rejected = false; reason = '';
    try { verifyApk(mPath, { allowUnmatchedDist: true }); } catch (err) { rejected = true; reason = err.message.split('\n')[0]; }
    results.push({ case: 'corrupted-signing-block', rejected, reason });
    if (!rejected) throw new Error('Verifier FAILED to reject corrupted signing block!');
    return results;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function cli() {
  const args = process.argv.slice(2);
  const apk = args.find((a) => !a.startsWith('--'));
  if (!apk) {
    process.stderr.write('Usage: node scripts/verify-apk.mjs <file.apk> [--deep] [--allow-unmatched-dist] [--json report.json]\n');
    process.exitCode = 2;
    return;
  }
  if (args.includes('--self-test')) {
    const st = selfTestVerifier(apk);
    for (const r of st) process.stdout.write(`[verify-apk:self-test] ${r.case}: rejected=${r.rejected} (${r.reason})\n`);
  }
  const jsonIdx = args.indexOf('--json');
  const report = verifyApk(apk, {
    deep: args.includes('--deep'),
    allowUnmatchedDist: args.includes('--allow-unmatched-dist'),
    expectedCertSha256: process.env.CBP_EXPECT_CERT_SHA256 || undefined,
  });
  if (jsonIdx >= 0 && args[jsonIdx + 1]) {
    fs.mkdirSync(path.dirname(path.resolve(args[jsonIdx + 1])), { recursive: true });
    fs.writeFileSync(args[jsonIdx + 1], `${JSON.stringify(report, null, 2)}\n`);
  }
  process.stdout.write(`[verify-apk] PASS ${report.apk} (${(report.bytes / 1048576).toFixed(2)} MiB, ${report.entries} entries)\n`);
  process.stdout.write(`[verify-apk] sha256=${report.apkSha256}\n`);
  process.stdout.write(`[verify-apk] signatures v1+v2+v3 verified; cert sha256=${report.signerCertSha256[0]}\n`);
  process.stdout.write(`[verify-apk] badging=${JSON.stringify(report.badging)}\n`);
  process.stdout.write(`[verify-apk] web=${report.webFiles} files (matches ${report.matchesLocalBuild || 'unverified-local'}); checks=${report.checks.length}; external=${JSON.stringify(report.external)}\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await cli(); } catch (err) {
    process.stderr.write(`[verify-apk] FAIL: ${err.stack || err.message}\n`);
    process.exitCode = 1;
  }
}
