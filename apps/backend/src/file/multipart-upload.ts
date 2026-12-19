/** Signed form uploads use fixed-size objects composed by the server. Small files need one form and no parts. */
export const UPLOAD_PART_SIZE = 32 * 1024 * 1024;

export const uploadPartCount = (size: number): number =>
  size > UPLOAD_PART_SIZE ? Math.ceil(size / UPLOAD_PART_SIZE) : 0;

export const uploadPartSize = (size: number, part: number): number =>
  Math.min(UPLOAD_PART_SIZE, size - (part - 1) * UPLOAD_PART_SIZE);

export const archiveUploadPrefix = (uuid: string): string => `staging/archive/${uuid}/`;

export const archiveUploadPartName = (uuid: string, part: number): string => archiveUploadPrefix(uuid) + part;
