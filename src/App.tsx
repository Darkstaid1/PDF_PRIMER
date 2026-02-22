import React, { useState, useEffect, useRef, useCallback } from 'react';
import * as pdfjsLib from 'pdfjs-dist';
import pdfWorker from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { Play, Pause, SkipForward, SkipBack, Maximize, Trash2, Upload, Shuffle, Repeat, Settings, EyeOff, List, X, CheckSquare, Square, AlertCircle, DownloadCloud } from 'lucide-react';

// Initialize PDF.js worker
pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorker;
// console.log('PDF Worker set to:', pdfWorker);

type PdfFile = {
  id: string;
  name: string;
  numPages: number;
  pdfDocument: any;
  enabled: boolean;
};

type PageRef = {
  pdfId: string;
  pageIndex: number;
  pdfDocument: any;
};

function shuffleArray<T>(array: T[]): T[] {
  const newArr = [...array];
  for (let i = newArr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [newArr[i], newArr[j]] = [newArr[j], newArr[i]];
  }
  return newArr;
}

export default function App() {
  const [pdfs, setPdfs] = useState<PdfFile[]>([]);
  const [pages, setPages] = useState<PageRef[]>([]);
  const renderingRef = useRef<Set<string>>(new Set());
  
  const [playbackOrder, setPlaybackOrder] = useState<number[]>([]);
  const [currentFrameIndex, setCurrentFrameIndex] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [fps, setFps] = useState(10);
  const fpsRef = useRef(10);
  const [isLooping, setIsLooping] = useState(true);
  const [randomMode, setRandomMode] = useState<'none' | 'per-pdf' | 'all'>('none');
  const [uiVisible, setUiVisible] = useState(true);
  const [isDragging, setIsDragging] = useState(false);
  const [showPdfList, setShowPdfList] = useState(false);
  
  // Page count filter state
  const [minPageFilter, setMinPageFilter] = useState(7);
  const [maxPageFilter, setMaxPageFilter] = useState(17);
  const [showFilterSettings, setShowFilterSettings] = useState(false);

  const lastFrameTimeRef = useRef<number>(0);
  const requestRef = useRef<number>();
  const currentFrameIndexRef = useRef(0);
  
  // Frame cache using ImageBitmap for high performance
  const frameCache = useRef<Map<string, ImageBitmap>>(new Map());
  const mainCanvasRef = useRef<HTMLCanvasElement>(null);
  const [bufferProgress, setBufferProgress] = useState<Set<string>>(new Set());
  
  // Sync ref with state
  useEffect(() => {
    fpsRef.current = fps;
  }, [fps]);
  
  useEffect(() => {
    currentFrameIndexRef.current = currentFrameIndex;
  }, [currentFrameIndex]);

  // Apply filter when range changes
  useEffect(() => {
    setPdfs(prev => prev.map(pdf => ({
      ...pdf,
      enabled: pdf.numPages >= minPageFilter && pdf.numPages <= maxPageFilter
    })));
  }, [minPageFilter, maxPageFilter]);

  // Handle file uploads
  const handleFiles = async (files: FileList | File[]) => {
    const newPdfs: PdfFile[] = [];
    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      if (file.type !== 'application/pdf') continue;
      
      try {
        const arrayBuffer = await file.arrayBuffer();
        const pdfDocument = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
        const numPages = pdfDocument.numPages;

        newPdfs.push({
          id: Math.random().toString(36).substring(7),
          name: file.name,
          numPages,
          pdfDocument,
          enabled: numPages >= minPageFilter && numPages <= maxPageFilter,
        });
      } catch (err) {
        console.error(`Failed to load PDF ${file.name}`, err);
      }
    }
    setPdfs(prev => [...prev, ...newPdfs]);
    if (newPdfs.length > 0 && !showPdfList) setShowPdfList(true);
  };

  const togglePdf = (id: string) => {
    setPdfs(prev => prev.map(pdf => pdf.id === id ? { ...pdf, enabled: !pdf.enabled } : pdf));
  };

  const removePdf = (id: string) => {
    setPdfs(prev => prev.filter(pdf => pdf.id !== id));
    // Cleanup cache for removed PDF
    const keysToRemove: string[] = [];
    frameCache.current.forEach((_, key) => {
        if (key.startsWith(id)) keysToRemove.push(key);
    });
    keysToRemove.forEach(key => {
        const bitmap = frameCache.current.get(key);
        if (bitmap) bitmap.close();
        frameCache.current.delete(key);
    });
    setBufferProgress(prev => {
        const next = new Set(prev);
        keysToRemove.forEach(k => next.delete(k));
        return next;
    });
  };

  const onFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files) handleFiles(e.target.files);
  };

  const onDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
    if (e.dataTransfer.files) handleFiles(e.dataTransfer.files);
  };

  // Generate pages array when pdfs change
  useEffect(() => {
    const newPages: PageRef[] = [];
    for (const pdf of pdfs) {
      if (!pdf.enabled) continue;
      for (let i = 1; i <= pdf.numPages; i++) {
        newPages.push({ pdfId: pdf.id, pageIndex: i, pdfDocument: pdf.pdfDocument });
      }
    }
    setPages(newPages);
  }, [pdfs]);

  const [isBuffering, setIsBuffering] = useState(false);

  // Force buffer all frames
  const bufferAll = () => {
    setIsBuffering(true);
  };

  // Optimized Background render to ImageBitmap
  useEffect(() => {
    let isCancelled = false;
    let timeoutId: NodeJS.Timeout;
    
    const renderLoop = async () => {
      if (isCancelled) return;
      
      const lookahead = isBuffering ? playbackOrder.length : 50; 
      const priorityIndices = new Set<number>();
      const currentIdx = currentFrameIndexRef.current;
      
      // Add upcoming frames to priority
      for (let i = 0; i < lookahead; i++) {
        const idx = (currentIdx + i) % playbackOrder.length;
        if (playbackOrder[idx] !== undefined) priorityIndices.add(playbackOrder[idx]);
      }
      
      // Sort pages: priority first, then others
      const sortedPages = [...pages].sort((a, b) => {
        const indexA = pages.indexOf(a);
        const indexB = pages.indexOf(b);
        const aPriority = priorityIndices.has(indexA) ? 1 : 0;
        const bPriority = priorityIndices.has(indexB) ? 1 : 0;
        return bPriority - aPriority;
      });

      let hasNewFrames = false;
      const newBufferedKeys = new Set<string>();

      // Process a batch of pages
      let processedCount = 0;
      for (const pageRef of sortedPages) {
        if (isCancelled) break;
        const key = `${pageRef.pdfId}-${pageRef.pageIndex}`;
        
        if (frameCache.current.has(key) || renderingRef.current.has(key)) continue;

        if (!pageRef.pdfDocument || pageRef.pageIndex < 1 || pageRef.pageIndex > pageRef.pdfDocument.numPages) {
             continue;
        }

        renderingRef.current.add(key);
        try {
          const page = await pageRef.pdfDocument.getPage(pageRef.pageIndex);
          const viewport = page.getViewport({ scale: 1.5 }); // Good quality
          
          // Use OffscreenCanvas if available, else standard canvas
          const canvas = document.createElement('canvas');
          canvas.width = viewport.width;
          canvas.height = viewport.height;
          const context = canvas.getContext('2d', { alpha: false, desynchronized: true });
          
          if (!context) {
             renderingRef.current.delete(key);
             continue;
          }
          
          await page.render({ canvasContext: context as any, viewport }).promise;
          
          // Create ImageBitmap - this is key for smooth playback
          const bitmap = await createImageBitmap(canvas);
          
          if (!isCancelled) {
            frameCache.current.set(key, bitmap);
            newBufferedKeys.add(key);
            hasNewFrames = true;
            processedCount++;
            
            // Update UI occasionally
            if (processedCount % 5 === 0) {
               setBufferProgress(prev => {
                 const next = new Set(prev);
                 newBufferedKeys.forEach(k => next.add(k));
                 return next;
               });
               newBufferedKeys.clear();
               await new Promise(resolve => setTimeout(resolve, 0));
            }
          }
        } catch (err: any) {
          if (err?.message?.includes('Invalid page request') || err?.name === 'RenderingCancelledException') {
            // do nothing
          } else {
            console.error('Failed to render page', err);
          }
        } finally {
          renderingRef.current.delete(key);
        }
        
        if (isBuffering && processedCount > 10) {
             break; 
        }
        if (!isBuffering && processedCount > 2) {
            break;
        }
      }
      
      if (hasNewFrames) {
         setBufferProgress(prev => {
           const next = new Set(prev);
           newBufferedKeys.forEach(k => next.add(k));
           return next;
         });
      }
      
      // Check if done buffering
      if (isBuffering) {
         const allBuffered = playbackOrder.every(idx => {
             const p = pages[idx];
             return p && frameCache.current.has(`${p.pdfId}-${p.pageIndex}`);
         });
         if (allBuffered) setIsBuffering(false);
      }
      
      if (!isCancelled) {
        timeoutId = setTimeout(renderLoop, 50);
      }
    };
    
    if (pages.length > 0) {
      renderLoop();
    }
    
    return () => { 
      isCancelled = true; 
      clearTimeout(timeoutId);
    };
  }, [pages, playbackOrder, isBuffering]);

  // Update playback order
  useEffect(() => {
    let newOrder: number[] = [];
    if (randomMode === 'none') {
      newOrder = pages.map((_, i) => i);
    } else if (randomMode === 'per-pdf') {
      const grouped = new Map<string, number[]>();
      pages.forEach((p, i) => {
        if (!grouped.has(p.pdfId)) grouped.set(p.pdfId, []);
        grouped.get(p.pdfId)!.push(i);
      });
      for (const indices of grouped.values()) {
        newOrder.push(...shuffleArray(indices));
      }
    } else if (randomMode === 'all') {
      newOrder = shuffleArray(pages.map((_, i) => i));
    }
    setPlaybackOrder(newOrder);
    setCurrentFrameIndex(0);
  }, [pages, randomMode]);

  // Draw current frame to canvas
  const drawFrame = useCallback(() => {
    const canvas = mainCanvasRef.current;
    if (!canvas) return;
    
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) return;

    const frameIdx = currentFrameIndexRef.current; // Use ref for latest index
    const pageIdx = playbackOrder[frameIdx];
    
    if (pageIdx === undefined) {
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        return;
    }

    const page = pages[pageIdx];
    if (!page) return;

    const key = `${page.pdfId}-${page.pageIndex}`;
    const bitmap = frameCache.current.get(key);

    if (bitmap) {
      // Resize canvas to match bitmap if needed (or scale bitmap to fit)
      // Better to resize canvas to ensure 1:1 pixel mapping for sharpness
      if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
      }
      ctx.drawImage(bitmap, 0, 0);
    } else {
       // Frame missing - maybe draw loading or keep last frame?
       // For now, keep last frame (do nothing) or draw a small indicator
       ctx.fillStyle = '#171717'; // Neutral 900
       ctx.fillRect(0, 0, 10, 10); // Tiny debug dot
    }
  }, [pages, playbackOrder]);

  // Animation Loop
  const animate = useCallback((time: number) => {
    if (!isPlaying || playbackOrder.length === 0) {
      requestRef.current = undefined;
      // Even if paused, we want to draw the current frame once
      drawFrame();
      return;
    }

    const interval = 1000 / fpsRef.current;
    const elapsed = time - lastFrameTimeRef.current;

    if (elapsed >= interval) {
      lastFrameTimeRef.current = time - (elapsed % interval);
      
      setCurrentFrameIndex(prev => {
        let next = prev + 1;
        if (next >= playbackOrder.length) {
          if (isLooping) next = 0;
          else {
            setIsPlaying(false);
            return prev;
          }
        }
        currentFrameIndexRef.current = next; // Update ref immediately
        return next;
      });
    }
    
    drawFrame(); // Draw every V-Sync
    requestRef.current = requestAnimationFrame(animate);
  }, [isPlaying, playbackOrder.length, isLooping, drawFrame]);

  // Trigger draw when currentFrameIndex changes manually (when paused)
  useEffect(() => {
    if (!isPlaying) {
        requestAnimationFrame(drawFrame);
    }
  }, [currentFrameIndex, drawFrame, isPlaying]);

  useEffect(() => {
    if (isPlaying) {
      lastFrameTimeRef.current = performance.now();
      requestRef.current = requestAnimationFrame(animate);
    } else if (requestRef.current) {
      cancelAnimationFrame(requestRef.current);
      requestRef.current = undefined;
    }
    return () => {
      if (requestRef.current) cancelAnimationFrame(requestRef.current);
    };
  }, [isPlaying, animate]);

  // Keyboard shortcuts
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      
      if (e.key.toLowerCase() === 'f') {
        e.preventDefault();
        if (!document.fullscreenElement) {
          document.documentElement.requestFullscreen().catch(err => console.error(err));
        } else {
          document.exitFullscreen().catch(err => console.error(err));
        }
      }
      if (e.key === 'Tab') {
        e.preventDefault();
        setUiVisible(v => !v);
      }
      if (e.key === ' ') {
        e.preventDefault();
        setIsPlaying(v => !v);
      }
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        setCurrentFrameIndex(prev => Math.min(playbackOrder.length - 1, prev + 1));
      }
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        setCurrentFrameIndex(prev => Math.max(0, prev - 1));
      }
    };
    
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [playbackOrder.length]);

  const clearAll = () => {
    setPdfs([]);
    setPages([]);
    frameCache.current.clear();
    setBufferProgress(new Set());
    renderingRef.current.clear();
    setIsPlaying(false);
    setCurrentFrameIndex(0);
    
    // Clear canvas
    const canvas = mainCanvasRef.current;
    if (canvas) {
        const ctx = canvas.getContext('2d');
        ctx?.clearRect(0, 0, canvas.width, canvas.height);
    }
  };

  const totalFrames = playbackOrder.length;
  const progress = totalFrames > 0 ? ((currentFrameIndex + 1) / totalFrames) * 100 : 0;

  return (
    <div 
      className="fixed inset-0 bg-neutral-950 text-neutral-100 font-sans flex flex-col overflow-hidden"
      onDragOver={(e) => { e.preventDefault(); setIsDragging(true); }}
      onDragLeave={() => setIsDragging(false)}
      onDrop={onDrop}
    >
      <div className="flex-1 flex overflow-hidden relative">
        {/* PDF List Panel - Sidebar */}
        <div 
          className={`bg-neutral-900/95 backdrop-blur-xl border-r border-white/10 z-20 transition-all duration-300 ease-in-out flex flex-col ${uiVisible && showPdfList ? 'w-80 translate-x-0 opacity-100' : 'w-0 -translate-x-full opacity-0 overflow-hidden'}`}
        >
          <div className="w-80 flex flex-col h-full">
            <div className="p-4 border-b border-white/10 flex justify-between items-center bg-neutral-800/50">
              <h3 className="font-medium text-white">Loaded PDFs ({pdfs.length})</h3>
              <div className="flex items-center gap-2">
                <button 
                  onClick={() => setShowFilterSettings(!showFilterSettings)} 
                  className={`p-1.5 rounded-md transition-colors ${showFilterSettings ? 'bg-indigo-500/20 text-indigo-400' : 'text-neutral-400 hover:text-white'}`}
                  title="Filter Settings"
                >
                  <Settings size={16} />
                </button>
                <button onClick={() => setShowPdfList(false)} className="text-neutral-400 hover:text-white">
                  <X size={18} />
                </button>
              </div>
            </div>
            
            {showFilterSettings && (
              <div className="p-4 border-b border-white/10 bg-neutral-900/50 space-y-3">
                <div className="text-xs font-medium text-neutral-400 uppercase tracking-wider">Auto-Enable Range</div>
                <div className="flex items-center gap-2">
                  <div className="flex-1">
                    <label className="text-[10px] text-neutral-500 block mb-1">Min Pages</label>
                    <input 
                      type="number" 
                      min={1} 
                      value={minPageFilter}
                      onChange={(e) => setMinPageFilter(Math.max(1, Number(e.target.value)))}
                      className="w-full bg-neutral-800 border border-white/10 rounded px-2 py-1 text-xs text-white focus:border-indigo-500 outline-none"
                    />
                  </div>
                  <div className="flex-1">
                    <label className="text-[10px] text-neutral-500 block mb-1">Max Pages</label>
                    <input 
                      type="number" 
                      min={1} 
                      value={maxPageFilter}
                      onChange={(e) => setMaxPageFilter(Math.max(1, Number(e.target.value)))}
                      className="w-full bg-neutral-800 border border-white/10 rounded px-2 py-1 text-xs text-white focus:border-indigo-500 outline-none"
                    />
                  </div>
                </div>
                <p className="text-[10px] text-neutral-500 italic">
                  PDFs outside this range will be unchecked by default.
                </p>
              </div>
            )}
            
            <div className="p-4 border-b border-white/10 flex gap-2">
              <label className="flex-1 flex items-center justify-center gap-2 px-3 py-2 bg-indigo-600 hover:bg-indigo-500 text-white rounded-lg cursor-pointer transition-colors text-sm font-medium">
                <Upload size={16} />
                Add PDFs
                <input type="file" multiple accept="application/pdf" className="hidden" onChange={onFileChange} />
              </label>
              <button 
                onClick={clearAll}
                className="px-3 py-2 bg-red-900/30 hover:bg-red-800/50 text-red-200 rounded-lg transition-colors text-sm font-medium border border-red-500/20"
                title="Clear All"
              >
                <Trash2 size={16} />
              </button>
            </div>

            <div className="overflow-y-auto p-2 space-y-2 flex-1">
              {pdfs.length === 0 ? (
                <div className="text-center p-8 text-neutral-500 text-sm">
                  <p className="mb-2">No PDFs loaded</p>
                  <p className="text-xs">Upload PDFs to get started</p>
                </div>
              ) : (
                pdfs.map(pdf => {
                  const isOutOfRange = pdf.numPages < minPageFilter || pdf.numPages > maxPageFilter;
                  return (
                    <div key={pdf.id} className={`flex items-center gap-3 p-3 rounded-lg transition-colors border border-transparent ${pdf.enabled ? 'bg-white/5 border-white/5' : 'opacity-50 hover:opacity-80'}`}>
                      <button onClick={() => togglePdf(pdf.id)} className="text-indigo-400 hover:text-indigo-300 flex-shrink-0">
                        {pdf.enabled ? <CheckSquare size={18} /> : <Square size={18} />}
                      </button>
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-2">
                          <div className="text-sm font-medium truncate text-neutral-200" title={pdf.name}>{pdf.name}</div>
                          {isOutOfRange && (
                            <span className="text-amber-500" title={`Outside page range (${minPageFilter}-${maxPageFilter})`}>
                              <AlertCircle size={12} />
                            </span>
                          )}
                        </div>
                        <div className={`text-xs ${isOutOfRange ? 'text-amber-500/70' : 'text-neutral-500'}`}>{pdf.numPages} pages</div>
                      </div>
                      <button onClick={() => removePdf(pdf.id)} className="text-neutral-600 hover:text-red-400 p-1 flex-shrink-0">
                        <Trash2 size={14} />
                      </button>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </div>

        {/* Main Content Area */}
        <div className="flex-1 relative flex items-center justify-center p-4 bg-black">
          {isDragging && (
            <div className="absolute inset-0 z-50 bg-indigo-500/20 backdrop-blur-sm border-4 border-indigo-500 border-dashed m-4 rounded-3xl flex items-center justify-center">
              <div className="text-4xl font-bold text-white drop-shadow-lg flex items-center gap-4">
                <Upload size={48} /> Drop PDFs Here
              </div>
            </div>
          )}

          {totalFrames === 0 && !isDragging ? (
            <div className="text-center space-y-6 max-w-md">
              <div className="w-24 h-24 bg-neutral-800 rounded-full flex items-center justify-center mx-auto mb-8 shadow-xl">
                <Upload size={40} className="text-neutral-400" />
              </div>
              <h1 className="text-3xl font-bold tracking-tight">PDF Video Player</h1>
              <p className="text-neutral-400">
                Load multiple PDFs and play them page by page like a video.
              </p>
              <label className="inline-flex items-center gap-2 px-6 py-3 bg-indigo-600 hover:bg-indigo-500 text-white rounded-full cursor-pointer transition-colors font-medium">
                <Upload size={20} />
                Select PDFs
                <input type="file" multiple accept="application/pdf" className="hidden" onChange={onFileChange} />
              </label>
              <div className="text-sm text-neutral-500 mt-8 space-y-2">
                <p><kbd className="bg-neutral-800 px-2 py-1 rounded">Space</kbd> Play/Pause</p>
                <p><kbd className="bg-neutral-800 px-2 py-1 rounded">F</kbd> Fullscreen</p>
                <p><kbd className="bg-neutral-800 px-2 py-1 rounded">Tab</kbd> Toggle UI</p>
              </div>
            </div>
          ) : (
            <div className="relative w-full h-full flex items-center justify-center">
               <canvas 
                 ref={mainCanvasRef}
                 className="max-w-full max-h-full object-contain shadow-2xl"
               />
            </div>
          )}
        </div>
      </div>

      {/* Bottom Control Bar - Fixed Layout */}
      {uiVisible && totalFrames > 0 && (
        <div className="bg-neutral-900 border-t border-white/10 z-40 flex flex-col shrink-0">
          {/* Timeline Scrubber */}
          <div className="h-8 bg-neutral-950 relative group cursor-pointer border-b border-white/5">
            {/* Buffer Indicator */}
            <div className="absolute inset-0 flex">
              {playbackOrder.map((pageIndex, i) => {
                const page = pages[pageIndex];
                const isBuffered = page && bufferProgress.has(`${page.pdfId}-${page.pageIndex}`);
                return (
                  <div 
                    key={i} 
                    className={`h-full flex-1 ${isBuffered ? 'bg-emerald-900/30' : 'bg-transparent'}`} 
                    style={{ minWidth: '1px' }}
                  />
                );
              })}
            </div>

            <div 
              className="absolute top-0 left-0 bottom-0 bg-indigo-900/30 transition-all duration-75"
              style={{ width: `${progress}%` }}
            />
            <div 
              className="absolute top-0 bottom-0 w-0.5 bg-indigo-500 z-10"
              style={{ left: `${progress}%` }}
            />
            <input 
              type="range" 
              min={0} 
              max={totalFrames - 1} 
              value={currentFrameIndex}
              onChange={(e) => setCurrentFrameIndex(Number(e.target.value))}
              className="absolute inset-0 w-full h-full opacity-0 cursor-pointer z-20"
            />
            <div className="absolute top-1 left-2 text-[10px] font-mono text-neutral-500 pointer-events-none flex items-center gap-2">
              <span>{currentFrameIndex + 1} / {totalFrames}</span>
              {isBuffering && <span className="text-emerald-500 animate-pulse">Buffering...</span>}
            </div>
          </div>

          <div className="p-4 flex flex-col gap-4">
            {/* Main Controls Row */}
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <button
                  onClick={() => setShowPdfList(!showPdfList)}
                  className={`p-2 rounded-lg transition-colors border ${showPdfList ? 'bg-indigo-500/20 text-indigo-400 border-indigo-500/30' : 'bg-neutral-800 text-neutral-400 border-white/5 hover:bg-neutral-700'}`}
                  title="PDF List"
                >
                  <List size={18} />
                </button>
                <button
                  onClick={bufferAll}
                  disabled={isBuffering}
                  className={`p-2 rounded-lg transition-colors border ${isBuffering ? 'bg-emerald-500/20 text-emerald-400 border-emerald-500/30' : 'bg-neutral-800 text-neutral-400 border-white/5 hover:bg-neutral-700'}`}
                  title="Buffer All Frames"
                >
                  <DownloadCloud size={18} className={isBuffering ? 'animate-bounce' : ''} />
                </button>
                <div className="w-px h-8 bg-white/10 mx-2" />
                
                <div className="flex items-center bg-neutral-800 rounded-lg p-1 border border-white/5">
                  <button 
                    onClick={() => setRandomMode('none')}
                    className={`px-3 py-1.5 rounded-md text-xs font-medium transition-colors ${randomMode === 'none' ? 'bg-neutral-700 text-white shadow-sm' : 'text-neutral-400 hover:text-white'}`}
                  >
                    Seq
                  </button>
                  <button 
                    onClick={() => setRandomMode('per-pdf')}
                    className={`px-3 py-1.5 rounded-md text-xs font-medium transition-colors ${randomMode === 'per-pdf' ? 'bg-neutral-700 text-white shadow-sm' : 'text-neutral-400 hover:text-white'}`}
                  >
                    Per-PDF
                  </button>
                  <button 
                    onClick={() => setRandomMode('all')}
                    className={`px-3 py-1.5 rounded-md text-xs font-medium transition-colors ${randomMode === 'all' ? 'bg-neutral-700 text-white shadow-sm' : 'text-neutral-400 hover:text-white'}`}
                  >
                    All
                  </button>
                </div>

                <button 
                  onClick={() => setIsLooping(!isLooping)}
                  className={`p-2 ml-2 rounded-lg transition-colors border ${isLooping ? 'bg-indigo-500/20 text-indigo-400 border-indigo-500/30' : 'bg-neutral-800 text-neutral-400 border-white/5 hover:bg-neutral-700'}`}
                  title="Loop Playback"
                >
                  <Repeat size={18} />
                </button>
              </div>

              <div className="flex items-center gap-6">
                <button 
                  onClick={() => setCurrentFrameIndex(prev => Math.max(0, prev - 1))}
                  className="text-neutral-400 hover:text-white transition-colors"
                >
                  <SkipBack size={24} />
                </button>
                <button 
                  onClick={() => setIsPlaying(!isPlaying)}
                  className="w-12 h-12 flex items-center justify-center bg-white text-black rounded-full hover:scale-105 active:scale-95 transition-all shadow-lg"
                >
                  {isPlaying ? <Pause size={24} className="fill-current" /> : <Play size={24} className="fill-current ml-1" />}
                </button>
                <button 
                  onClick={() => setCurrentFrameIndex(prev => Math.min(playbackOrder.length - 1, prev + 1))}
                  className="text-neutral-400 hover:text-white transition-colors"
                >
                  <SkipForward size={24} />
                </button>
              </div>

              <div className="flex items-center gap-2">
                <button 
                  onClick={() => {
                    if (!document.fullscreenElement) {
                      document.documentElement.requestFullscreen().then(() => {
                        setUiVisible(false);
                      }).catch(err => console.error(err));
                    } else {
                      document.exitFullscreen().catch(err => console.error(err));
                    }
                  }}
                  className="p-2 text-neutral-400 hover:text-white transition-colors bg-neutral-800 rounded-lg border border-white/5"
                  title="Fullscreen (F)"
                >
                  <Maximize size={18} />
                </button>
                <button 
                  onClick={() => setUiVisible(false)}
                  className="p-2 text-neutral-400 hover:text-white transition-colors bg-neutral-800 rounded-lg border border-white/5"
                  title="Hide UI (Tab)"
                >
                  <EyeOff size={18} />
                </button>
              </div>
            </div>

            {/* FPS Control Panel */}
            <div className="bg-neutral-950/50 rounded-xl p-4 border border-white/5">
              <div className="flex items-center gap-4 mb-3">
                <span className="text-xs font-bold text-neutral-400 uppercase tracking-wider w-12">FPS: {fps}</span>
                <input 
                  type="range" 
                  min={1} 
                  max={360} 
                  value={fps}
                  onChange={(e) => setFps(Number(e.target.value) || 1)}
                  className="flex-1 h-2 bg-neutral-800 rounded-lg appearance-none cursor-pointer accent-indigo-500"
                />
              </div>
              <div className="flex flex-wrap gap-1 justify-between">
                {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 14, 17, 24, 30, 45, 60, 120, 240, 360].map(val => (
                  <button
                    key={val}
                    onClick={() => setFps(val)}
                    className={`flex-1 min-w-[32px] text-[10px] py-1.5 rounded border transition-all ${fps === val ? 'bg-indigo-600 text-white border-indigo-500 shadow-lg shadow-indigo-500/20 scale-105 font-bold' : 'bg-neutral-800 text-neutral-500 border-white/5 hover:bg-neutral-700 hover:text-neutral-300'}`}
                  >
                    {val}
                  </button>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
