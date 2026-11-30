import { useEffect, useRef, useState } from 'react';
import jsQR from 'jsqr';
import { Monitor, QrCode, Pause, Play, Unplug, RefreshCw, Upload, CheckCircle2, AlertTriangle } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { useToast } from '@/hooks/use-toast';
import {
  PAIRING_PREFIX,
  disconnectShopPc,
  getShopPcConnection,
  pairWithShopPc,
  retrySkippedPhotos,
  sendExistingPhotos,
  setShopPcPaused,
  subscribeShopPcStatus,
  testShopPc,
  type ShopPcConnection,
  type ShopPcStatus,
} from '@/lib/shop-pc';

function QrScanner({ onCode, onError }: { onCode: (code: string) => void; onError: (msg: string) => void }) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const doneRef = useRef(false);
  const onCodeRef = useRef(onCode);
  const onErrorRef = useRef(onError);
  onCodeRef.current = onCode;
  onErrorRef.current = onError;

  useEffect(() => {
    let stream: MediaStream | null = null;
    let raf = 0;
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d', { willReadFrequently: true });

    const tick = () => {
      const video = videoRef.current;
      if (doneRef.current || !video || !ctx) return;
      if (video.readyState >= 2 && video.videoWidth) {
        const scale = Math.min(1, 640 / video.videoWidth);
        canvas.width = Math.round(video.videoWidth * scale);
        canvas.height = Math.round(video.videoHeight * scale);
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
        const found = jsQR(img.data, img.width, img.height, { inversionAttempts: 'dontInvert' });
        if (found?.data?.startsWith(PAIRING_PREFIX)) {
          doneRef.current = true;
          onCodeRef.current(found.data);
          return;
        }
      }
      raf = requestAnimationFrame(tick);
    };

    navigator.mediaDevices
      .getUserMedia({ video: { facingMode: 'environment' }, audio: false })
      .then((s) => {
        stream = s;
        if (videoRef.current) {
          videoRef.current.srcObject = s;
          void videoRef.current.play();
        }
        raf = requestAnimationFrame(tick);
      })
      .catch(() => onErrorRef.current('Could not open the camera. Paste the pairing code instead.'));

    return () => {
      doneRef.current = true;
      cancelAnimationFrame(raf);
      stream?.getTracks().forEach((t) => t.stop());
    };
  }, []);

  return (
    <div className="relative overflow-hidden rounded-lg bg-black aspect-square">
      <video ref={videoRef} playsInline muted className="h-full w-full object-cover" />
      <div className="pointer-events-none absolute inset-10 rounded-lg border-2 border-white/80" />
    </div>
  );
}

function timeAgo(ts: number | null) {
  if (!ts) return '';
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export function ShopPcCard() {
  const { toast } = useToast();
  const [conn, setConn] = useState<ShopPcConnection | null>(null);
  const [status, setStatus] = useState<ShopPcStatus | null>(null);
  const [phoneName, setPhoneName] = useState('');
  const [sendExisting, setSendExisting] = useState(false);
  const [pasteCode, setPasteCode] = useState('');
  const [scanning, setScanning] = useState(false);
  const [busy, setBusy] = useState(false);

  const reload = async () => setConn(await getShopPcConnection());

  useEffect(() => {
    void reload();
    return subscribeShopPcStatus(setStatus);
  }, []);

  const pair = async (code: string) => {
    setScanning(false);
    setBusy(true);
    try {
      const c = await pairWithShopPc(code, phoneName, sendExisting);
      setConn(c);
      setPasteCode('');
      toast({ title: 'Connected to shop PC', description: `New photos will be sent to ${c.pcName} automatically.` });
    } catch (error) {
      toast({ title: 'Pairing failed', description: error instanceof Error ? error.message : 'Try again.', variant: 'destructive' });
    } finally {
      setBusy(false);
    }
  };

  const run = async (fn: () => Promise<unknown>, ok?: string) => {
    setBusy(true);
    try {
      await fn();
      await reload();
      if (ok) toast({ title: ok });
    } catch (error) {
      toast({ title: 'Something went wrong', description: error instanceof Error ? error.message : 'Try again.', variant: 'destructive' });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2"><Monitor className="h-5 w-5" />Send to shop PC</CardTitle>
        <CardDescription>
          Optional. Every saved photo is also sent to the shop PC in the background. Photos stay on this phone and all other features work as before.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {!conn ? (
          <>
            <Input placeholder="Phone name (e.g. Photographer 1)" value={phoneName} onChange={(e) => setPhoneName(e.target.value)} />
            <label className="flex items-center justify-between gap-3 text-sm">
              <span>Also send photos already on this phone</span>
              <Switch checked={sendExisting} onCheckedChange={setSendExisting} />
            </label>
            <Button className="w-full" disabled={busy} onClick={() => setScanning(true)}>
              <QrCode className="mr-2 h-4 w-4" />Scan QR code on shop PC
            </Button>
            <div className="flex gap-2">
              <Input placeholder="…or paste pairing code" value={pasteCode} onChange={(e) => setPasteCode(e.target.value)} />
              <Button variant="outline" disabled={busy || !pasteCode.trim()} onClick={() => void pair(pasteCode)}>Connect</Button>
            </div>
          </>
        ) : (
          <>
            <div className="rounded-lg border p-3 text-sm space-y-1">
              <div className="flex items-center justify-between">
                <span className="font-medium">{conn.pcName}</span>
                <span className="text-muted-foreground">as {conn.phoneName}</span>
              </div>
              {status && (
                <>
                  <div className="flex items-center gap-2">
                    {status.paused ? (
                      <><Pause className="h-4 w-4 text-amber-500" />Paused</>
                    ) : status.lastError ? (
                      <><AlertTriangle className="h-4 w-4 text-destructive" /><span className="text-destructive">{status.lastError}</span></>
                    ) : status.waiting > 0 ? (
                      <><Upload className="h-4 w-4 text-primary" />Sending… {status.waiting} waiting</>
                    ) : (
                      <><CheckCircle2 className="h-4 w-4 text-green-600" />{status.olderNotSent ? 'All new photos sent' : 'All photos sent'}</>
                    )}
                  </div>
                  <div className="text-muted-foreground">
                    Sent today: {status.sentToday}{status.lastSentAt ? ` · last ${timeAgo(status.lastSentAt)}` : ''}
                    {status.waiting > 0 && status.lastError ? ` · ${status.waiting} waiting` : ''}
                  </div>
                </>
              )}
            </div>
            {status && status.skippedPhotos.length > 0 && (
              <div className="rounded-lg border border-destructive/40 bg-destructive/5 p-3 text-sm space-y-2">
                <div className="font-medium text-destructive">
                  {status.skippedPhotos.length} photo{status.skippedPhotos.length === 1 ? '' : 's'} not sent
                </div>
                <ul className="max-h-40 overflow-y-auto space-y-1 text-xs">
                  {status.skippedPhotos.slice(0, 50).map((p) => (
                    <li key={p.filename}><span className="font-mono">{p.filename}</span> - {p.reason}</li>
                  ))}
                </ul>
                <Button size="sm" variant="outline" onClick={retrySkippedPhotos}>
                  <RefreshCw className="mr-2 h-4 w-4" />Try these again
                </Button>
              </div>
            )}
            <div className="grid grid-cols-2 gap-2">
              <Button variant="outline" disabled={busy} onClick={() => void run(async () => {
                const name = await testShopPc();
                toast({ title: 'PC is reachable', description: name });
              })}>
                <RefreshCw className="mr-2 h-4 w-4" />Test
              </Button>
              <Button variant="outline" disabled={busy} onClick={() => void run(() => setShopPcPaused(!conn.paused))}>
                {conn.paused ? <><Play className="mr-2 h-4 w-4" />Resume</> : <><Pause className="mr-2 h-4 w-4" />Pause</>}
              </Button>
              <Button
                variant="outline"
                disabled={busy || !status?.olderNotSent}
                onClick={() => {
                  const n = status?.olderNotSent ?? 0;
                  void run(sendExistingPhotos, `Sending ${n} older photo${n === 1 ? '' : 's'}`);
                }}
              >
                <Upload className="mr-2 h-4 w-4" />
                {status?.olderNotSent ? `Send ${status.olderNotSent} older` : 'No older to send'}
              </Button>
              <Button variant="outline" disabled={busy} onClick={() => void run(disconnectShopPc, 'Disconnected from shop PC')}>
                <Unplug className="mr-2 h-4 w-4" />Disconnect
              </Button>
            </div>
          </>
        )}
      </CardContent>

      <Dialog open={scanning} onOpenChange={setScanning}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Scan the shop PC QR code</DialogTitle>
            <DialogDescription>On the PC, open the receiver page and click "Add phone".</DialogDescription>
          </DialogHeader>
          {scanning && (
            <QrScanner
              onCode={(code) => void pair(code)}
              onError={(msg) => {
                setScanning(false);
                toast({ title: 'Camera unavailable', description: msg, variant: 'destructive' });
              }}
            />
          )}
        </DialogContent>
      </Dialog>
    </Card>
  );
}
