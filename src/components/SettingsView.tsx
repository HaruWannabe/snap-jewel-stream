import { useState, useEffect } from 'react';
import { ArrowLeft, Plus, Trash2, Download, AlertTriangle, HardDrive, Share2, Link2, CheckCircle2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  getPrefixes,
  savePrefixes,
  getStorageUsage,
  deleteAllPhotos,
  getAllPhotos,
  getTaggingLineConnection,
  saveTaggingLineConnection,
  type TaggingLineConnection,
  PrefixItem,
} from '@/lib/storage';
import { EXPORT_BATCH_SIZE, exportPhotoBatch, exportAndShareAllBatches, type ExportablePhoto } from '@/lib/export';
import { useToast } from '@/hooks/use-toast';
import { ShopPcCard } from '@/components/ShopPcCard';
import { normalizeTaggingLineBaseUrl, testTaggingLineConnection } from '@/lib/tagging-line';

interface SettingsViewProps {
  onBack: () => void;
}

export function SettingsView({ onBack }: SettingsViewProps) {
  const { toast } = useToast();
  
  const [prefixes, setPrefixes] = useState<PrefixItem[]>([]);
  const [newCode, setNewCode] = useState('');
  const [newName, setNewName] = useState('');
  const [storageInfo, setStorageInfo] = useState({ count: 0, sizeBytes: 0 });
  const [showDeleteDialog, setShowDeleteDialog] = useState(false);
  const [isPreparingExport, setIsPreparingExport] = useState(false);
  const [isExporting, setIsExporting] = useState(false);
  const [exportingBatchIndex, setExportingBatchIndex] = useState<number | null>(null);
  const [exportProgress, setExportProgress] = useState({ current: 0, total: 0 });
  const [exportPlan, setExportPlan] = useState<{
    photos: ExportablePhoto[];
    batchSize: number;
    batchCount: number;
  } | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);
  const [isSharingAll, setIsSharingAll] = useState(false);
  const [sharingProgress, setSharingProgress] = useState({ currentBatch: 0, totalBatches: 0, photosInBatch: 0, totalPhotosInBatch: 0 });
  const [connection, setConnection] = useState<TaggingLineConnection>({ baseUrl: '', deviceKey: '' });
  const [isTestingConnection, setIsTestingConnection] = useState(false);
  const [connectionStatus, setConnectionStatus] = useState<string | null>(null);

  useEffect(() => {
    loadData();
  }, []);

  const loadData = async () => {
    const loadedPrefixes = await getPrefixes();
    setPrefixes(loadedPrefixes);
    
    const usage = await getStorageUsage();
    setStorageInfo(usage);
    setConnection(await getTaggingLineConnection());
  };

  const handleSaveConnection = async () => {
    try {
      const normalized = connection.baseUrl.trim()
        ? normalizeTaggingLineBaseUrl(connection.baseUrl)
        : '';
      const next = { ...connection, baseUrl: normalized, deviceKey: connection.deviceKey.trim() };
      await saveTaggingLineConnection(next);
      setConnection(next);
      setConnectionStatus(null);
      toast({ title: 'Connection saved', description: 'These settings are stored on this device.' });
    } catch (error) {
      toast({ title: 'Invalid server address', description: error instanceof Error ? error.message : 'Enter a valid server address.', variant: 'destructive' });
    }
  };

  const handleTestConnection = async () => {
    setIsTestingConnection(true);
    setConnectionStatus(null);
    try {
      const normalized = normalizeTaggingLineBaseUrl(connection.baseUrl);
      const next = { ...connection, baseUrl: normalized, deviceKey: connection.deviceKey.trim() };
      if (!next.deviceKey) throw new Error('Enter the device key first.');
      await saveTaggingLineConnection(next);
      setConnection(next);
      const count = await testTaggingLineConnection(next);
      setConnectionStatus(`Connected · ${count} sublot${count === 1 ? '' : 's'} available`);
      toast({ title: 'Connection successful', description: `${count} sublots are available.` });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to reach the server.';
      setConnectionStatus(message);
      toast({ title: 'Connection test failed', description: message, variant: 'destructive' });
    } finally {
      setIsTestingConnection(false);
    }
  };

  const handleAddPrefix = async () => {
    if (!newCode.trim() || !newName.trim()) return;
    
    const code = newCode.toUpperCase().trim();
    if (prefixes.some(p => p.code === code)) {
      toast({
        title: 'Prefix already exists',
        description: `${code} is already in your list.`,
        variant: 'destructive',
      });
      return;
    }
    
    const updated = [...prefixes, { code, name: newName.trim() }];
    await savePrefixes(updated);
    setPrefixes(updated);
    setNewCode('');
    setNewName('');
    
    toast({
      title: 'Prefix added',
      description: `${code} (${newName.trim()}) has been added.`,
    });
  };

  const handleRemovePrefix = async (code: string) => {
    if (prefixes.length <= 1) {
      toast({
        title: 'Cannot remove',
        description: 'You must have at least one prefix.',
        variant: 'destructive',
      });
      return;
    }
    
    const updated = prefixes.filter(p => p.code !== code);
    await savePrefixes(updated);
    setPrefixes(updated);
    
    toast({
      title: 'Prefix removed',
      description: `${code} has been removed.`,
    });
  };

  const handlePrepareExport = async () => {
    setIsPreparingExport(true);
    try {
      const photos = await getAllPhotos();
      if (photos.length === 0) {
        setExportPlan(null);
        toast({
          title: 'No photos',
          description: 'There are no photos to export.',
          variant: 'destructive',
        });
        return;
      }

      const exportable: ExportablePhoto[] = photos.map((p) => ({
        id: p.id,
        filename: p.filename,
      }));
      const batchSize = EXPORT_BATCH_SIZE;
      const batchCount = Math.ceil(exportable.length / batchSize);

      setExportPlan({ photos: exportable, batchSize, batchCount });
      toast({
        title: 'Export ready',
        description: `Your export is split into ${batchCount} ZIP file${batchCount === 1 ? '' : 's'} (${batchSize} photos per batch).`,
      });
    } catch (err) {
      console.error('Prepare export error:', err);
      toast({
        title: 'Export setup failed',
        description: 'Failed to prepare batches. Please try again.',
        variant: 'destructive',
      });
    } finally {
      setIsPreparingExport(false);
    }
  };

  const handleDownloadBatch = async (batchIndex: number) => {
    if (!exportPlan) return;

    const start = batchIndex * exportPlan.batchSize;
    const end = Math.min(start + exportPlan.batchSize, exportPlan.photos.length);
    const batchPhotos = exportPlan.photos.slice(start, end);
    if (batchPhotos.length === 0) return;

    setIsExporting(true);
    setExportingBatchIndex(batchIndex);
    setExportProgress({ current: 0, total: batchPhotos.length });

    try {
      const result = await exportPhotoBatch(batchPhotos, {
        batchIndex,
        batchCount: exportPlan.batchCount,
        onProgress: (current, total) => setExportProgress({ current, total }),
      });

      if (result.success) {
        toast({
          title: 'Batch exported',
          description: `Batch ${batchIndex + 1} downloaded (${result.count} photos).`,
        });
      }
    } catch (err) {
      console.error('Batch export error:', err);
      toast({
        title: 'Export failed',
        description: `Failed to export Batch ${batchIndex + 1}. Please try again.`,
        variant: 'destructive',
      });
    } finally {
      setIsExporting(false);
      setExportingBatchIndex(null);
      setExportProgress({ current: 0, total: 0 });
    }
  };

  const handleShareAllBatches = async () => {
    if (!exportPlan) return;

    setIsSharingAll(true);
    setSharingProgress({ currentBatch: 0, totalBatches: exportPlan.batchCount, photosInBatch: 0, totalPhotosInBatch: 0 });

    try {
      const result = await exportAndShareAllBatches(exportPlan.photos, exportPlan.batchSize, {
        onBatchStart: (batchIndex, batchCount, photosInBatch) => {
          setSharingProgress(prev => ({
            ...prev,
            currentBatch: batchIndex + 1,
            totalBatches: batchCount,
            totalPhotosInBatch: photosInBatch,
            photosInBatch: 0,
          }));
        },
        onPhotoProgress: (current, total) => {
          setSharingProgress(prev => ({
            ...prev,
            photosInBatch: current,
            totalPhotosInBatch: total,
          }));
        },
        onBatchComplete: (batchIndex) => {
          toast({
            title: `Batch ${batchIndex + 1} shared`,
            description: `Successfully shared batch ${batchIndex + 1} of ${exportPlan.batchCount}.`,
          });
        },
      });

      if (result.success) {
        toast({
          title: 'All batches shared!',
          description: `Successfully shared ${result.batchesShared} ZIP files with ${result.totalPhotos} photos.`,
        });
      }
    } catch (err) {
      console.error('Share all batches error:', err);
      toast({
        title: 'Sharing failed',
        description: 'Failed to share batches. Please try downloading individually.',
        variant: 'destructive',
      });
    } finally {
      setIsSharingAll(false);
      setSharingProgress({ currentBatch: 0, totalBatches: 0, photosInBatch: 0, totalPhotosInBatch: 0 });
    }
  };

  const handleDeleteAll = async () => {
    setIsDeleting(true);
    try {
      await deleteAllPhotos();
      setShowDeleteDialog(false);
      await loadData();
      
      toast({
        title: 'All photos deleted',
        description: 'Your photo library has been cleared.',
      });
    } catch (err) {
      toast({
        title: 'Delete failed',
        description: 'Failed to delete photos. Please try again.',
        variant: 'destructive',
      });
    } finally {
      setIsDeleting(false);
    }
  };

  const formatBytes = (bytes: number) => {
    if (bytes === 0) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
  };

  return (
    <div className="min-h-screen bg-background">
      {/* Header */}
      <div className="flex items-center gap-3 px-4 py-3 bg-card border-b border-border">
        <Button variant="ghost" size="icon" onClick={onBack}>
          <ArrowLeft className="h-5 w-5" />
        </Button>
        <h1 className="text-lg font-semibold">Settings</h1>
      </div>
      
      <div className="p-4 space-y-6 pb-safe">
        <ShopPcCard />

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2"><Link2 className="h-5 w-5" />Tagging Line connection</CardTitle>
            <CardDescription>Connected work is optional. Manual photo capture remains available.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            <div className="space-y-1.5">
              <label htmlFor="tagging-line-url" className="text-sm font-medium">Server base URL</label>
              <Input id="tagging-line-url" type="url" inputMode="url" autoCapitalize="none" autoCorrect="off" placeholder="https://server.example" value={connection.baseUrl} onChange={(event) => setConnection((value) => ({ ...value, baseUrl: event.target.value }))} maxLength={2048} />
            </div>
            <div className="space-y-1.5">
              <label htmlFor="tagging-line-key" className="text-sm font-medium">Device key</label>
              <Input id="tagging-line-key" type="password" autoCapitalize="none" autoCorrect="off" placeholder="Device key" value={connection.deviceKey} onChange={(event) => setConnection((value) => ({ ...value, deviceKey: event.target.value }))} maxLength={1024} />
            </div>
            <div className="grid grid-cols-2 gap-2">
              <Button variant="outline" onClick={handleSaveConnection}>Save connection</Button>
              <Button onClick={handleTestConnection} disabled={isTestingConnection || !connection.baseUrl.trim() || !connection.deviceKey.trim()}>
                {isTestingConnection ? 'Testing…' : 'Test connection'}
              </Button>
            </div>
            {connectionStatus && <p className="flex items-center gap-2 text-sm text-muted-foreground"><CheckCircle2 className="h-4 w-4" />{connectionStatus}</p>}
          </CardContent>
        </Card>

        {/* Product Prefixes */}
        <Card>
          <CardHeader>
            <CardTitle>Product Prefixes</CardTitle>
            <CardDescription>Manage the product codes for filenames</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            {/* Current prefixes */}
            <div className="space-y-2">
              {prefixes.map((prefix) => (
                <div
                  key={prefix.code}
                  className="flex items-center justify-between p-3 bg-muted rounded-lg"
                >
                  <div>
                    <span className="font-mono font-semibold">{prefix.code}</span>
                    <span className="text-muted-foreground ml-2">({prefix.name})</span>
                  </div>
                  <Button
                    variant="ghost"
                    size="icon"
                    onClick={() => handleRemovePrefix(prefix.code)}
                    disabled={prefixes.length <= 1}
                  >
                    <Trash2 className="h-4 w-4 text-destructive" />
                  </Button>
                </div>
              ))}
            </div>
            
            {/* Add new prefix */}
            <div className="flex gap-2">
              <Input
                placeholder="Code (e.g., AWER)"
                value={newCode}
                onChange={(e) => setNewCode(e.target.value.toUpperCase())}
                className="font-mono flex-1"
                maxLength={6}
              />
              <Input
                placeholder="Name (e.g., Earring)"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                className="flex-1"
              />
              <Button
                variant="outline"
                size="icon"
                onClick={handleAddPrefix}
                disabled={!newCode.trim() || !newName.trim()}
              >
                <Plus className="h-4 w-4" />
              </Button>
            </div>
          </CardContent>
        </Card>
        
        {/* Storage */}
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <HardDrive className="h-5 w-5" />
              Storage
            </CardTitle>
            <CardDescription>
              {storageInfo.count} photos • {formatBytes(storageInfo.sizeBytes)}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            <Button
              onClick={handlePrepareExport}
              disabled={isPreparingExport || isExporting || storageInfo.count === 0}
              className="w-full"
              variant="outline"
            >
              <Download className="h-4 w-4 mr-2" />
              {isPreparingExport
                ? 'Preparing batches...'
                : exportPlan
                  ? `Refresh Export Batches (${exportPlan.batchCount})`
                  : `Prepare Export Batches (${storageInfo.count})`}
            </Button>

            {exportPlan && (
              <div className="space-y-2">
                <p className="text-sm text-muted-foreground">
                  Download each ZIP one-by-one to avoid iPhone memory crashes. ({exportPlan.batchSize} photos per batch)
                </p>

                {/* Share All Batches Button */}
                <Button
                  onClick={handleShareAllBatches}
                  disabled={isPreparingExport || isExporting || isSharingAll}
                  className="w-full"
                  variant="default"
                >
                  <Share2 className="h-4 w-4 mr-2" />
                  {isSharingAll
                    ? `Sharing Batch ${sharingProgress.currentBatch}/${sharingProgress.totalBatches}... (${sharingProgress.photosInBatch}/${sharingProgress.totalPhotosInBatch})`
                    : `Share All ${exportPlan.batchCount} Batches to WhatsApp/Telegram`}
                </Button>

                <div className="space-y-2">
                  {Array.from({ length: exportPlan.batchCount }).map((_, idx) => {
                    const start = idx * exportPlan.batchSize;
                    const end = Math.min(start + exportPlan.batchSize, exportPlan.photos.length);
                    const count = Math.max(0, end - start);
                    const isThisBatch = exportingBatchIndex === idx;

                    return (
                      <Button
                        key={idx}
                        onClick={() => handleDownloadBatch(idx)}
                        disabled={isPreparingExport || isExporting || isSharingAll}
                        className="w-full"
                        variant="secondary"
                      >
                        <Download className="h-4 w-4 mr-2" />
                        {isThisBatch
                          ? `Exporting Batch ${idx + 1}... ${exportProgress.current}/${exportProgress.total}`
                          : `Download Batch ${idx + 1} (${count})`}
                      </Button>
                    );
                  })}
                </div>
              </div>
            )}
            
            <Button
              onClick={() => setShowDeleteDialog(true)}
              disabled={storageInfo.count === 0}
              variant="destructive"
              className="w-full"
            >
              <Trash2 className="h-4 w-4 mr-2" />
              Delete All Photos
            </Button>
          </CardContent>
        </Card>
        
        {/* About */}
        <Card>
          <CardHeader>
            <CardTitle>About</CardTitle>
          </CardHeader>
          <CardContent>
            <p className="text-sm text-muted-foreground">
              Jewellery Photo Capture v1.0
            </p>
            <p className="text-sm text-muted-foreground mt-1">
              Fast, reliable photography for your showroom
            </p>
          </CardContent>
        </Card>
      </div>
      
      {/* Delete confirmation dialog */}
      <Dialog open={showDeleteDialog} onOpenChange={setShowDeleteDialog}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-destructive">
              <AlertTriangle className="h-5 w-5" />
              Delete All Photos?
            </DialogTitle>
            <DialogDescription>
              This will permanently delete all {storageInfo.count} photos from your device.
              This action cannot be undone.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="flex-row gap-2">
            <Button
              variant="outline"
              onClick={() => setShowDeleteDialog(false)}
              className="flex-1"
            >
              Cancel
            </Button>
            <Button
              variant="destructive"
              onClick={handleDeleteAll}
              disabled={isDeleting}
              className="flex-1"
            >
              {isDeleting ? 'Deleting...' : 'Delete All'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
