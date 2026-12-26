import React, { useEffect, useRef, useState } from 'react';
import { Html5Qrcode, Html5QrcodeSupportedFormats } from "html5-qrcode";
import { X, Camera, Zap, ZapOff, ScanBarcode } from 'lucide-react';
import { selectPreferredBackCameraId } from '../utils/cameraSelection';
import { playScanFeedbackSound, type SalesScanFeedback } from '../utils/scanFeedbackSound';

interface BarcodeScannerModalProps {
    isOpen: boolean;
    onClose: () => void;
    onScan: (code: string) => Promise<{ success: boolean; message?: string; feedback?: SalesScanFeedback }>;
}

const BarcodeScannerModal: React.FC<BarcodeScannerModalProps> = ({ isOpen, onClose, onScan }) => {
    const [isScanning, setIsScanning] = useState(false);
    const [torchOn, setTorchOn] = useState(false);
    const [cameraError, setCameraError] = useState<string | null>(null);
    const lastScanTimeRef = useRef<number>(0);
    const [feedback, setFeedback] = useState<{ type: 'success' | 'error' | 'info', message: string } | null>(null);

    const scannerRef = useRef<Html5Qrcode | null>(null);
    const startPromiseRef = useRef<Promise<void> | null>(null);
    const stopPromiseRef = useRef<Promise<void> | null>(null);
    const regionId = "html5-qrcode-reader";

    // Base64 Beep Sound (Short, high-pitched)
    const BEEP_SOUND = "data:audio/wav;base64,UklGRl9vT19XQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YV9vT18AZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAACAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIC";

    const playLegacySuccessSound = () => {
        try {
            const audio = new Audio(BEEP_SOUND);
            audio.volume = 0.5;
            const playPromise = audio.play();

            if (playPromise !== undefined) {
                playPromise.catch(error => {
                    console.warn("Autoplay prevented or audio failed:", error);
                });
            }
        } catch (e) {
            console.error("Audio playback failed", e);
        }
    };

    const triggerVibration = (pattern: number | number[]) => {
        if (navigator.vibrate) {
            navigator.vibrate(pattern);
        }
    };

    const isBenignTransitionError = (error: unknown): boolean => {
        const message = (error as any)?.message || String(error || '');
        return message.includes('already under transition') || message.includes('Cannot transition to a new state');
    };

    const startScanner = async (): Promise<void> => {
        if (scannerRef.current || startPromiseRef.current) {
            return startPromiseRef.current || Promise.resolve();
        }

        const startOp = (async () => {
            if (stopPromiseRef.current) {
                try {
                    await stopPromiseRef.current;
                } catch {
                    // no-op; we're about to retry startup
                }
            }
            if (!isOpen) return;

            setCameraError(null);

            const formatsToSupport = [
                Html5QrcodeSupportedFormats.EAN_13,
                Html5QrcodeSupportedFormats.EAN_8,
                Html5QrcodeSupportedFormats.CODE_128,
                Html5QrcodeSupportedFormats.CODE_39,
                Html5QrcodeSupportedFormats.UPC_A,
                Html5QrcodeSupportedFormats.UPC_E,
                Html5QrcodeSupportedFormats.QR_CODE,
            ];

            const html5QrCode = new Html5Qrcode(regionId, {
                formatsToSupport,
                // Android WebView's experimental detector can terminate the app
                // when its bundled Google Play Services version does not match.
                useBarCodeDetectorIfSupported: false,
                verbose: false,
            });
            scannerRef.current = html5QrCode;

            const config = {
                fps: 20, // Increased FPS for better capturing
                qrbox: (viewFinderWidth: number, viewFinderHeight: number) => {
                    const minEdgeSize = Math.min(viewFinderWidth, viewFinderHeight);
                    const qrboxSize = Math.floor(minEdgeSize * 0.7);
                    return { width: qrboxSize, height: qrboxSize };
                },
                aspectRatio: 1.0,
            };

            let cameraConfig: string | MediaTrackConstraints = { facingMode: "environment" };
            try {
                const cameras = await Html5Qrcode.getCameras();
                const preferredCameraId = selectPreferredBackCameraId(cameras);
                if (preferredCameraId) {
                    cameraConfig = preferredCameraId;
                    console.info(`[ScannerCamera] Cámara seleccionada: ${preferredCameraId}`);
                }
            } catch (cameraDiscoveryError) {
                console.warn('[ScannerCamera] No se pudieron enumerar las cámaras; usando facingMode.', cameraDiscoveryError);
            }

            await html5QrCode.start(
                cameraConfig,
                config,
                async (decodedText) => {
                    const now = Date.now();
                    // Debounce: 1.5s using Ref for immediate check
                    if (now - lastScanTimeRef.current < 1500) {
                        return;
                    }

                    // Update timestamp immediately
                    lastScanTimeRef.current = now;

                    try {
                        const result = await onScan(decodedText);

                        if (result.feedback === 'handled') {
                            setFeedback({ type: 'info', message: result.message || 'Código leído' });
                        } else if (result.success) {
                            if (result.feedback === 'added') playScanFeedbackSound('added');
                            else playLegacySuccessSound();
                            setFeedback({ type: 'success', message: result.message || 'Producto Agregado' });
                            triggerVibration(50);
                        } else {
                            if (result.feedback === 'not-found' || result.feedback === 'rejected') playScanFeedbackSound('not-found');
                            triggerVibration([100, 50, 100]);
                            setFeedback({ type: 'error', message: result.message || 'Producto no encontrado' });
                        }
                    } catch (e) {
                        console.error("Scan processing error", e);
                    }

                    // Clear feedback after 2s
                    setTimeout(() => setFeedback(null), 2000);
                },
                (errorMessage) => {
                    // Ignore scan errors, they happen constantly when no code is in view
                }
            );
            setIsScanning(true);
        })().catch(async (err: any) => {
            console.error("Error starting scanner", err);
            let msg = "No se pudo acceder a la cámara.";
            if (err?.name === 'NotAllowedError') msg = "Permiso denegado. Habilite el acceso a la cámara.";
            if (err?.name === 'NotFoundError') msg = "No se encontró ninguna cámara.";
            if (err?.name === 'NotReadableError') msg = "La cámara está en uso por otra aplicación.";
            if (window.location.protocol === 'http:' && window.location.hostname !== 'localhost') {
                msg += " (Requiere HTTPS o localhost)";
            }
            setCameraError(`${msg} [${err?.name || 'Error'}: ${err?.message || JSON.stringify(err)}]`);
            const scanner = scannerRef.current;
            scannerRef.current = null;
            setIsScanning(false);
            setTorchOn(false);
            if (scanner) {
                try {
                    await scanner.clear();
                } catch {
                    // ignore cleanup errors after failed start
                }
            }
        }).finally(() => {
            startPromiseRef.current = null;
        });

        startPromiseRef.current = startOp;
        return startOp;
    };

    const stopScanner = async (): Promise<void> => {
        if (stopPromiseRef.current) {
            return stopPromiseRef.current;
        }

        const stopOp = (async () => {
            if (startPromiseRef.current) {
                try {
                    await startPromiseRef.current;
                } catch {
                    // start failures are already handled and should not block stop
                }
            }

            const scanner = scannerRef.current;
            scannerRef.current = null;

            if (!scanner) {
                setIsScanning(false);
                setTorchOn(false);
                return;
            }

            try {
                await scanner.stop();
            } catch (e) {
                if (!isBenignTransitionError(e)) {
                    console.error("Error stopping scanner", e);
                }
            }

            try {
                await scanner.clear();
            } catch (e) {
                // When scanner is already disposed by another transition, ignore.
                if (!isBenignTransitionError(e)) {
                    console.error("Error clearing scanner", e);
                }
            }

            setIsScanning(false);
            setTorchOn(false);
        })().finally(() => {
            stopPromiseRef.current = null;
        });

        stopPromiseRef.current = stopOp;
        return stopOp;
    };

    useEffect(() => {
        if (isOpen) {
            void startScanner();
        } else {
            void stopScanner();
        }

        return () => {
            void stopScanner();
        };
    }, [isOpen]);

    const toggleTorch = () => {
        if (scannerRef.current) {
            const newTorchState = !torchOn;
            scannerRef.current.applyVideoConstraints({
                advanced: [{ torch: newTorchState }]
            } as any).then(() => {
                setTorchOn(newTorchState);
            }).catch(e => {
                console.warn("Torch not supported", e);
            });
        }
    };

    if (!isOpen) return null;

    return (
        <div className="fixed inset-0 z-[100] bg-black flex flex-col">
            {/* Header */}
            <div className="flex justify-between items-center p-4 bg-black/50 absolute top-0 left-0 right-0 z-10">
                <div className="text-white flex items-center gap-2">
                    <ScanBarcode className="text-blue-400" />
                    <span className="font-bold">Escáner Rápido</span>
                </div>
                <button onClick={onClose} className="p-2 bg-white/10 rounded-full text-white hover:bg-white/20">
                    <X size={24} />
                </button>
            </div>

            {/* Camera Viewport */}
            <div className="flex-1 relative bg-black flex items-center justify-center overflow-hidden">
                <div id={regionId} className="w-full h-full object-cover"></div>

                {/* Overlay Guides */}
                <div className="absolute inset-0 pointer-events-none flex items-center justify-center">
                    <div className="w-64 h-64 border-2 border-blue-500/50 rounded-3xl relative">
                        <div className="absolute top-0 left-0 w-6 h-6 border-t-4 border-l-4 border-blue-400 rounded-tl-xl"></div>
                        <div className="absolute top-0 right-0 w-6 h-6 border-t-4 border-r-4 border-blue-400 rounded-tr-xl"></div>
                        <div className="absolute bottom-0 left-0 w-6 h-6 border-b-4 border-l-4 border-blue-400 rounded-bl-xl"></div>
                        <div className="absolute bottom-0 right-0 w-6 h-6 border-b-4 border-r-4 border-blue-400 rounded-br-xl"></div>

                        {/* Scanning Line Animation */}
                        <div className="absolute top-0 left-0 right-0 h-0.5 bg-red-500 shadow-[0_0_10px_rgba(239,68,68,0.8)] animate-[scan_2s_ease-in-out_infinite]"></div>
                    </div>
                </div>

                {/* Feedback Toast */}
                {feedback && (
                    <div className={`absolute top-1/4 left-1/2 -translate-x-1/2 px-6 py-3 rounded-full shadow-2xl font-bold text-white flex items-center gap-2 animate-in zoom-in-90 ${feedback.type === 'success' ? 'bg-emerald-500' : feedback.type === 'info' ? 'bg-slate-700' : 'bg-red-500'}`}>
                        {feedback.type === 'error' ? <ZapOff size={20} /> : <Camera size={20} />}
                        <span role={feedback.type === 'error' ? 'alert' : 'status'}>{feedback.message}</span>
                    </div>
                )}

                {cameraError && (
                    <div className="absolute inset-0 flex items-center justify-center bg-gray-900 text-white p-8 text-center">
                        <div>
                            <Camera size={48} className="mx-auto mb-4 text-gray-600" />
                            <p className="text-lg font-bold mb-2">Cámara no disponible</p>
                            <p className="text-sm text-gray-400">{cameraError}</p>
                        </div>
                    </div>
                )}
            </div>

            {/* Controls Footer */}
            <div className="p-6 bg-gray-900 pb-10 flex justify-between items-center gap-4">
                <button
                    onClick={toggleTorch}
                    className={`p-4 rounded-full ${torchOn ? 'bg-yellow-400 text-black' : 'bg-gray-800 text-gray-400'}`}
                >
                    <Zap size={24} fill={torchOn ? "currentColor" : "none"} />
                </button>

                <div className="text-center">
                    <p className="text-gray-400 text-xs uppercase tracking-widest mb-1">Modo Continuo</p>
                    <p className="text-white font-bold text-sm">Escanee múltiples productos</p>
                </div>

                <button
                    onClick={onClose}
                    className="px-6 py-3 bg-gray-800 text-white rounded-xl font-bold hover:bg-gray-700"
                >
                    LISTO
                </button>
            </div>

            <style>{`
                @keyframes scan {
                    0% { top: 10%; opacity: 0; }
                    10% { opacity: 1; }
                    90% { opacity: 1; }
                    100% { top: 90%; opacity: 0; }
                }
            `}</style>
        </div>
    );
};

export default BarcodeScannerModal;
