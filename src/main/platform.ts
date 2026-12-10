import { createDecipheriv } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { MailTheme } from '../shared/mail';

export interface NativePlatform {
  openExternal(url: string): Promise<void>;
  chooseAttachments(): Promise<string[]>;
  chooseAttachmentDestination(name: string): Promise<string | null>;
  protect(bytes: Buffer): Promise<Buffer>;
  unprotect(bytes: Buffer): Promise<Buffer>;
  setTheme(theme: MailTheme): Promise<void>;
  setCloseToTray(enabled: boolean): Promise<void>;
  installUpdate(path: string): Promise<void>;
}

export interface CredentialStorage {
  available(): Promise<boolean>;
  encrypt(value: string): Promise<Buffer>;
  decrypt(ciphertext: Buffer): Promise<{ value: string; migrate: boolean }>;
}

const dpapiFormat = Buffer.from('mm5:');
const chromiumFormat = Buffer.from('v10');

export function windowsCredentials(profile: string, native: NativePlatform): CredentialStorage {
  let legacyKey: Promise<Buffer> | undefined;

  async function readLegacyKey(): Promise<Buffer> {
    const state = JSON.parse(await readFile(join(profile, 'Local State'), 'utf8')) as {
      os_crypt?: { encrypted_key?: string };
    };
    const wrapped = Buffer.from(state.os_crypt?.encrypted_key ?? '', 'base64');
    if (wrapped.subarray(0, 5).toString('ascii') !== 'DPAPI') throw new Error('Legacy credential key is unavailable.');
    return native.unprotect(wrapped.subarray(5));
  }

  return {
    async available() {
      try {
        await native.protect(Buffer.from([0]));
        return true;
      } catch {
        return false;
      }
    },
    async encrypt(value) {
      const ciphertext = await native.protect(Buffer.from(value, 'utf8'));
      return Buffer.concat([dpapiFormat, ciphertext]);
    },
    async decrypt(ciphertext) {
      if (ciphertext.subarray(0, dpapiFormat.length).equals(dpapiFormat)) {
        const bytes = await native.unprotect(ciphertext.subarray(dpapiFormat.length));
        return { value: bytes.toString('utf8'), migrate: false };
      }
      if (!ciphertext.subarray(0, chromiumFormat.length).equals(chromiumFormat)) {
        const bytes = await native.unprotect(ciphertext);
        return { value: bytes.toString('utf8'), migrate: true };
      }
      // Electron's Windows key provider stores the DPAPI-wrapped v10 key in Local State.
      legacyKey ??= readLegacyKey().catch((error) => {
        legacyKey = undefined;
        throw error;
      });
      const decipher = createDecipheriv('aes-256-gcm', await legacyKey, ciphertext.subarray(3, 15));
      decipher.setAuthTag(ciphertext.subarray(-16));
      const bytes = Buffer.concat([decipher.update(ciphertext.subarray(15, -16)), decipher.final()]);
      return { value: bytes.toString('utf8'), migrate: true };
    },
  };
}
