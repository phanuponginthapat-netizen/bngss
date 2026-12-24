export type DriveUrlSigner = (
  db: any,
  bucket: string,
  path: string,
  expiresInSeconds?: number,
) => Promise<string | null>;

// Re-sign stored media against Google Drive (when signDrive is supplied) or active Storage fallback.
// Never save or serve expiring links. Stored values are either a private object path
// ("scans/2026-11-13/x.jpg"), a storage URL from any backend (public/signed/authenticated), or a data URL.
export async function kioskMediaUrl(
  db: any,
  raw: unknown,
  defaultBucket = "face-photos",
  signDrive?: DriveUrlSigner,
): Promise<string | null> {
  if (typeof raw !== "string" || !raw) return null;
  if (/^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(raw)) return raw;
  if (/^(data:|blob:)/i.test(raw)) return null;
  const match = raw.match(/\/storage\/v1\/object\/(?:public|sign|authenticated)\/([^/?]+)\/([^?]+)/);
  let bucket = defaultBucket;
  let path = "";
  if (match) {
    bucket = match[1];
    path = decodeURIComponent(match[2]);
  } else if (/^https?:\/\//i.test(raw)) {
    // a link that is not a storage object of this bucket set cannot be re-signed here
    return null;
  } else {
    path = decodeURIComponent(raw);
  }
  path = path.replace(/^\/+/, "");
  if (!bucket || !path) return null;
  if (signDrive) {
    const driveUrl = await signDrive(db, bucket, path, 3600).catch(() => null);
    if (driveUrl) return driveUrl;
  }
  const { data, error } = await db.storage.from(bucket).createSignedUrl(path, 3600);
  if (error || !data?.signedUrl) return null;
  return data.signedUrl;
}
