import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Button } from "@/components/ui/button";
import { ExternalLink, Download, FileText, Loader2, RotateCw } from "lucide-react";
import { renderPdfToImages, type WorksheetPageImage } from "@/lib/pdfWorksheet";
import { useBodyScrollLock } from "@/hooks/useBodyScrollLock";
import { resolveStorageUrl } from '@/lib/storageUrl';
import { clearDriveSignedUrlCache } from '@/lib/driveFirstStorage';
import { isImageMime, isPdfMime } from "@/lib/homeworkStorage";
import { IdCardPhoto } from '@/components/IdCardPhoto';

interface Props {
  bucket: string;
  path: string;
  name: string;
  mime?: string;
  size?: number;
}

const isVideo = (n: string, m?: string) => (!!m && m.startsWith("video/")) || /\.(mp4|webm|mov|m4v)$/i.test(n);
const isAudio = (n: string, m?: string) => (!!m && m.startsWith("audio/")) || /\.(mp3|wav|ogg|m4a|aac)$/i.test(n);

export function SubmissionAttachmentPreview({ bucket, path, name, mime, size }: Props) {
  const [url, setUrl] = useState<string>("");
  const [loading, setLoading] = useState(true);
  const [zoom, setZoom] = useState(false);
  const [retry, setRetry] = useState(0);
  useBodyScrollLock(zoom);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setUrl('');
    resolveStorageUrl(bucket, path).then(resolved => {
      if (!cancelled) {
        setUrl(resolved);
        setLoading(false);
      }
    }).catch(() => {
      if (!cancelled) {
        setUrl("");
        setLoading(false);
      }
    });
    return () => { cancelled = true; };
  }, [bucket, path, retry]);

  const handleRetry = () => {
    clearDriveSignedUrlCache(bucket, path);
    setRetry(v => v + 1);
  };

  const header = (
    <div className="flex items-center justify-between gap-2 text-xs">
      <div className="flex items-center gap-1.5 min-w-0">
        <FileText className="w-3.5 h-3.5 shrink-0 text-muted-foreground" />
        <span className="truncate font-medium">{name}</span>
        {size ? <span className="text-muted-foreground shrink-0">· {Math.round(size / 1024)} KB</span> : null}
      </div>
      {url && (
        <div className="flex items-center gap-1 shrink-0">
          <Button asChild size="sm" variant="ghost" className="h-6 px-2">
            <a href={url} target="_blank" rel="noreferrer"><ExternalLink className="w-3 h-3" /></a>
          </Button>
          <Button asChild size="sm" variant="ghost" className="h-6 px-2">
            <a href={url} download={name}><Download className="w-3 h-3" /></a>
          </Button>
        </div>
      )}
    </div>
  );

  if (loading) {
    return (
      <div className="border rounded-md p-2 bg-muted/20">
        {header}
        <div className="h-24 flex items-center justify-center text-muted-foreground">
          <Loader2 className="w-4 h-4 animate-spin" />
        </div>
      </div>
    );
  }

  if (!url) {
    return (
      <div className="border rounded-md p-2 bg-destructive/5 text-xs text-destructive flex items-center justify-between gap-2">
        <span className="truncate">โหลดไม่สำเร็จ: {name}</span>
        <Button type="button" size="sm" variant="outline" className="h-7 px-2 shrink-0" onClick={handleRetry}>
          <RotateCw className="w-3 h-3 mr-1" /> ลองใหม่
        </Button>
      </div>
    );
  }

  return (
    <div className="border rounded-md p-2 bg-muted/20 space-y-2">
      {header}
      {isImageMime(mime, name) ? (
        <>
          <div
            className="h-64 w-full rounded overflow-hidden cursor-zoom-in"
            onClick={(e) => {
              if ((e.target as HTMLElement).closest("button")) return;
              setZoom(true);
            }}
          >
            <IdCardPhoto url={path} bucket={bucket} name={name} fit="contain" />
          </div>
          {zoom && createPortal(
            <div
              className="fixed inset-0 z-[100] bg-black/90 flex items-center justify-center p-4 cursor-zoom-out"
              onClick={() => setZoom(false)}
            >
              <img src={url} alt={name} className="max-w-full max-h-full object-contain" />
            </div>,
            document.body
          )}
        </>
      ) : isPdfMime(mime, name) ? (
        <PdfPreviewImages url={url} name={name} onRetry={handleRetry} />
      ) : isVideo(name, mime) ? (
        <video controls preload="metadata" className="w-full max-h-80 rounded bg-black">
          <source src={url} />
        </video>
      ) : isAudio(name, mime) ? (
        <audio controls src={url} className="w-full" />
      ) : (
        <div className="text-xs text-muted-foreground">ไม่รองรับการดูตัวอย่าง — กดเปิด/ดาวน์โหลดด้านบน</div>
      )}
    </div>
  );
}

function PdfPreviewImages({ url, name, onRetry }: { url: string; name: string; onRetry: () => void }) {
  const [pages, setPages] = useState<WorksheetPageImage[]>([]);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setPages([]);
    setFailed(false);
    renderPdfToImages(url, 760)
      .then((imgs) => { if (!cancelled) setPages(imgs.slice(0, 2)); })
      .catch(() => { if (!cancelled) setFailed(true); });
    return () => { cancelled = true; };
  }, [url]);

  if (failed) {
    return (
      <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
        <span>ดูตัวอย่าง PDF ไม่สำเร็จ — กดเปิด/ดาวน์โหลดด้านบน</span>
        <Button type="button" size="sm" variant="outline" className="h-7 px-2 shrink-0" onClick={onRetry}>
          <RotateCw className="w-3 h-3 mr-1" /> ลองใหม่
        </Button>
      </div>
    );
  }
  if (!pages.length) return <div className="h-28 flex items-center justify-center text-muted-foreground"><Loader2 className="w-4 h-4 animate-spin" /></div>;
  return (
    <div className="space-y-2">
      {pages.map((p) => (
        <img key={p.page} src={p.dataUrl} alt={`${name} หน้า ${p.page}`} loading="lazy" className="w-full rounded border bg-white object-contain" />
      ))}
    </div>
  );
}

export default SubmissionAttachmentPreview;
