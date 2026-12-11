/**
 * v1 + v2 + v3 APK signing with full STORED-entry 4-byte alignment.
 *
 * Why not call signApk() directly?
 * `apk_sign_ts`'s V1Signer appends META-INF/MANIFEST.MF, CERT.SF and CERT.RSA as STORED entries
 * without local-extra padding, then immediately computes v2/v3 over those unaligned bytes.
 * Android PackageManager does not require META-INF alignment, but `zipalign -c -v 4` checks every
 * STORED entry. Here we run:
 *   sanitize -> v1 sign -> align all STORED local records (contents & CRCs unchanged)
 *   -> v2 & v3 sign over the aligned v1 APK -> insert "APK Sig Block 42".
 * v1 verifies uncompressed entry digests (unchanged by local-extra padding); v2/v3 hash the
 * final aligned byte layout, so all three schemes and zipalign stay valid simultaneously.
 */
import { ApkSigner, SigningKey, createSigningBlock, findEndOfCentralDirectory } from 'apk_sign_ts';

const V2_PAIR_ID = 0x7109871A;
const V3_PAIR_ID = 0xF05368C0;
const PAD_EXTRA_ID = 0xCAFE;

function findEocdOffset(buf) {
  const min = Math.max(0, buf.length - 22 - 65535);
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === 0x06054B50 && i + 22 + buf.readUInt16LE(i + 20) === buf.length) return i;
  }
  throw new Error('EOCD not found');
}

/** Re-emit local file records in-place order, padding every STORED data offset to a multiple of 4. */
export function alignStoredEntries(input) {
  const apk = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  const eocdOff = findEocdOffset(apk);
  const disk = apk.readUInt16LE(eocdOff + 4);
  const cdDisk = apk.readUInt16LE(eocdOff + 6);
  if (disk !== 0 || cdDisk !== 0) throw new Error('Multi-disk ZIP is not supported');
  const count = apk.readUInt16LE(eocdOff + 10);
  const cdOff = apk.readUInt32LE(eocdOff + 16);

  const entries = [];
  let p = cdOff;
  for (let i = 0; i < count; i++) {
    if (apk.readUInt32LE(p) !== 0x02014B50) throw new Error(`Bad CD record #${i}`);
    const method = apk.readUInt16LE(p + 10);
    const csize = apk.readUInt32LE(p + 20);
    const nlen = apk.readUInt16LE(p + 28);
    const elen = apk.readUInt16LE(p + 30);
    const clen = apk.readUInt16LE(p + 32);
    const lho = apk.readUInt32LE(p + 42);
    if (apk.readUInt32LE(lho) !== 0x04034B50) throw new Error(`Bad local header for entry #${i}`);
    const lnlen = apk.readUInt16LE(lho + 26);
    const lelen = apk.readUInt16LE(lho + 28);
    const dataOff = lho + 30 + lnlen + lelen;
    entries.push({
      lho,
      method,
      name: apk.subarray(lho + 30, lho + 30 + lnlen),
      localFixed: apk.subarray(lho, lho + 30),
      data: apk.subarray(dataOff, dataOff + csize),
      cdRecord: apk.subarray(p, p + 46 + nlen + elen + clen),
    });
    p += 46 + nlen + elen + clen;
  }
  entries.sort((a, b) => a.lho - b.lho);

  const localParts = [];
  const cdParts = [];
  let offset = 0;
  for (const e of entries) {
    const fixed = Buffer.from(e.localFixed);
    let extra = Buffer.alloc(0);
    if (e.method === 0) {
      const pad = (4 - ((offset + 30 + e.name.length) % 4)) % 4;
      if (pad) {
        extra = Buffer.alloc(4 + pad);
        extra.writeUInt16LE(PAD_EXTRA_ID, 0);
        extra.writeUInt16LE(pad, 2);
      }
    }
    fixed.writeUInt16LE(extra.length, 28);
    const cd = Buffer.from(e.cdRecord);
    cd.writeUInt32LE(offset, 42);
    localParts.push(fixed, e.name, extra, e.data);
    cdParts.push(cd);
    offset += fixed.length + e.name.length + extra.length + e.data.length;
  }
  const cdStart = offset;
  const cdBuf = Buffer.concat(cdParts);
  const newEocd = Buffer.from(apk.subarray(eocdOff));
  newEocd.writeUInt32LE(cdBuf.length, 12);
  newEocd.writeUInt32LE(cdStart, 16);
  return Buffer.concat([...localParts, cdBuf, newEocd]);
}

export async function signApkAligned(unsignedApk, privateKeyPem, certificatePem, { digestAlgorithm = 'SHA-256' } = {}) {
  const signingKey = SigningKey.fromPEM(privateKeyPem, certificatePem);
  const signer = new ApkSigner({ signingKey, digestAlgorithm });
  const clean = signer.sanitizeApk(new Uint8Array(unsignedApk));
  const v1Apk = await signer.v1Signer.sign(clean);
  const alignedV1 = alignStoredEntries(v1Apk);

  const eocd = findEndOfCentralDirectory(alignedV1);
  if (!eocd) throw new Error('EOCD not found after v1 alignment');
  const cdOffset = eocd.centralDirectoryOffset;
  const eocdOffset = eocd.recordOffset;
  const { v2Value } = await signer.v2Signer.sign(alignedV1, cdOffset, eocdOffset);
  const { v3Value } = await signer.v3Signer.sign(alignedV1, cdOffset, eocdOffset);
  const block = createSigningBlock([
    { id: V2_PAIR_ID, value: v2Value },
    { id: V3_PAIR_ID, value: v3Value },
  ]);
  const signedApk = signer.insertSigningBlock(alignedV1, block, cdOffset, eocdOffset);
  return { signedApk, signatureSize: block.length, digestAlgorithm };
}
