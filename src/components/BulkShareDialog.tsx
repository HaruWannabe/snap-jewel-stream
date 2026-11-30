import { useEffect, useState } from 'react';
import { Monitor, Send, CheckCircle2, Loader2, ArrowLeft } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { useToast } from '@/hooks/use-toast';
import { exportPhotoBatch } from '@/lib/export';
import { getShopPcConnection, resendToShopPc, type ShopPcConnection } from '@/lib/shop-pc';
import type { PhotoMetadata } from '@/lib/storage';

/** Smaller than the Settings export so each ZIP stays well within what iPhone share targets (Telegram etc.) can upload. */
export const SELECTED_SHARE_BATCH_SIZE = 25;

interface BulkShareDialogProps {
  open: boolean;
  photos: PhotoMetadata[];
  onOpenChange: (open: boolean) => void;
  onSentToPc: () => void;
}

export function BulkShareDialog({ open, photos, onOpenChange, onSentToPc }: BulkShareDialogProps) {
  const { toast } = useToast();
  const [conn, setConn] = useState<ShopPcConnection | null>(null);
  const [mode, setMode] = useState<'choose' | 'zip'>('choose');
  const [busyBatch, setBusyBatch] = useState<number | null>(null);
  const [progress, setProgress] = useState({ current: 0, total: 0 });
  const [doneBatches, setDoneBatches] = useState<Set<number>>(new Set());
  const [sendingPc, setSendingPc] = useState(false);

  useEffect(() => {
    if (!open) return;
    setMode('choose');
    setDoneBatches(new Set());
    void getShopPcConnection().then(setConn);
  }, [open]);

  const batchCount = Math.ceil(photos.length / SELECTED_SHARE_BATCH_SIZE);
  const count = photos.length;
  const plural = (n: number) => `${n} photo${n === 1 ? '' : 's'}`;

  const sendToPc = async () => {
    setSendingPc(true);
    try {
      const n = await resendToShopPc(photos.map((p) => p.id));
      toast({ title: `Sending ${plural(n)} to ${conn?.pcName ?? 'shop PC'}`, description: 'They go in the background. Watch the PC badge on the camera screen.' });
      onSentToPc();
      onOpenChange(false);
    } catch (error) {
      toast({ title: 'Could not send to PC', description: error instanceof Error ? error.message : 'Try again.', variant: 'destructive' });
    } finally {
      setSendingPc(false);
    }
  };

  const shareBatch = async (index: number) => {
    const batch = photos.slice(index * SELECTED_SHARE_BATCH_SIZE, (index + 1) * SELECTED_SHARE_BATCH_SIZE);
    const date = new Date().toISOString().slice(0, 10);
    const filename = batchCount > 1
      ? `jewellery-photos-${date}-part-${index + 1}-of-${batchCount}.zip`
      : `jewellery-photos-${date}-${batch.length}.zip`;
    setBusyBatch(index);
    setProgress({ current: 0, total: batch.length });
    try {
      await exportPhotoBatch(batch.map((p) => ({ id: p.id, filename: p.filename })), {
        filename,
        onProgress: (current, total) => setProgress({ current, total }),
      });
      setDoneBatches((prev) => new Set(prev).add(index));
    } catch (error) {
      toast({ title: 'ZIP export failed', description: error instanceof Error ? error.message : 'Try again.', variant: 'destructive' });
    } finally {
      setBusyBatch(null);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(o) => busyBatch === null && !sendingPc && onOpenChange(o)}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Share {plural(count)}</DialogTitle>
          <DialogDescription>
            {mode === 'choose' ? 'Choose how to send the selected photos.' : `Tap each part to open the share sheet (Telegram, WhatsApp, Files…). ${SELECTED_SHARE_BATCH_SIZE} photos per ZIP.`}
          </DialogDescription>
        </DialogHeader>

        {mode === 'choose' ? (
          <div className="space-y-3">
            <button
              type="button"
              disabled={!conn || sendingPc}
              onClick={() => void sendToPc()}
              className="w-full flex items-start gap-3 rounded-lg border p-4 text-left transition-colors hover:bg-muted disabled:opacity-50 disabled:hover:bg-transparent"
            >
              {sendingPc ? <Loader2 className="h-6 w-6 mt-0.5 animate-spin text-primary" /> : <Monitor className="h-6 w-6 mt-0.5 text-primary" />}
              <div>
                <div className="font-medium">Send to shop PC</div>
                <div className="text-sm text-muted-foreground">
                  {conn
                    ? `Sends to ${conn.pcName} again, even if already sent before.`
                    : 'Not connected. Pair this phone in Settings → Send to shop PC first.'}
                </div>
              </div>
            </button>
            <button
              type="button"
              onClick={() => (batchCount === 1 ? void shareBatch(0) : setMode('zip'))}
              disabled={busyBatch !== null}
              className="w-full flex items-start gap-3 rounded-lg border p-4 text-left transition-colors hover:bg-muted disabled:opacity-50"
            >
              {busyBatch !== null ? <Loader2 className="h-6 w-6 mt-0.5 animate-spin text-primary" /> : <Send className="h-6 w-6 mt-0.5 text-primary" />}
              <div>
                <div className="font-medium">Share as ZIP</div>
                <div className="text-sm text-muted-foreground">
                  {busyBatch !== null
                    ? `Preparing ZIP… ${progress.current}/${progress.total}`
                    : doneBatches.has(0) && batchCount === 1
                      ? 'Shared ✓ - tap to share again'
                      : batchCount === 1
                        ? 'Telegram, WhatsApp, Files or any app.'
                        : `Telegram, WhatsApp, Files… Split into ${batchCount} ZIPs of up to ${SELECTED_SHARE_BATCH_SIZE}.`}
                </div>
              </div>
            </button>
          </div>
        ) : (
          <div className="space-y-2">
            <div className="max-h-[50vh] overflow-y-auto space-y-2">
              {Array.from({ length: batchCount }, (_, i) => {
                const from = i * SELECTED_SHARE_BATCH_SIZE + 1;
                const to = Math.min((i + 1) * SELECTED_SHARE_BATCH_SIZE, count);
                const busy = busyBatch === i;
                return (
                  <Button
                    key={i}
                    variant={doneBatches.has(i) ? 'outline' : 'default'}
                    className="w-full justify-between"
                    disabled={busyBatch !== null}
                    onClick={() => void shareBatch(i)}
                  >
                    <span>Part {i + 1} of {batchCount} · photos {from}–{to}</span>
                    {busy ? (
                      <span className="flex items-center gap-1"><Loader2 className="h-4 w-4 animate-spin" />{progress.current}/{progress.total}</span>
                    ) : doneBatches.has(i) ? (
                      <CheckCircle2 className="h-4 w-4 text-green-600" />
                    ) : null}
                  </Button>
                );
              })}
            </div>
            <Button variant="ghost" className="w-full" disabled={busyBatch !== null} onClick={() => setMode('choose')}>
              <ArrowLeft className="mr-2 h-4 w-4" />Back
            </Button>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
