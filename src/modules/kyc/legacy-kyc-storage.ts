import { NotFoundException } from '@nestjs/common';

export function legacyKycObjectPath(reference: string, storageUrl: string): string {
  // Match the original path before URL normalization can remove dot segments.
  const match = /^(https:\/\/[^/?#]+)\/storage\/v1\/object\/public\/kyc-documents\/([^?#]+)$/.exec(reference);
  try {
    if (!match || /[\\\x00-\x20\x7f]/.test(match[1])) throw new Error();
    const source = new URL(match[1]);
    const configured = new URL(storageUrl);
    if (source.protocol !== 'https:' || source.origin !== configured.origin ||
        source.username || source.password || configured.username || configured.password ||
        configured.pathname !== '/' || configured.search || configured.hash) throw new Error();
    const segments = match[2].split('/').map(segment => decodeURIComponent(segment));
    if (segments.some(segment => !segment || segment === '.' || segment === '..' ||
        /[/\\?#%\x00-\x1f\x7f]/.test(segment))) throw new Error();
    return segments.join('/');
  } catch {
    throw new NotFoundException('This document has an unsupported storage link. Please request a new upload.');
  }
}
