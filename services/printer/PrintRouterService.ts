import { eligiblePrinters } from './PrinterPreferences';
import { PrintOutputError } from './PrintFeedback';
import { BusinessConfig, PrinterDevice } from '../../types';
import { LocalPrintAgentService } from './LocalPrintAgentService';
import { nativePrintBridge } from './NativePrintBridge';
import { isAndroidNativePrintRuntime } from './PrintRuntime';
import { isZebraZd411UsbLabel } from './ZebraZd411';

export type PrinterRole = 'TICKET' | 'LABEL' | 'KITCHEN' | 'LOGISTICS';

interface RouteAndPrintParams {
    config: BusinessConfig;
    html: string;
    role: PrinterRole;
    terminalId?: string;
    jobType?: string;
    referenceId?: string;
    copies?: number;
    preferredPrinterId?: string;
}

interface RouteAndPrintEscPosParams {
    config: BusinessConfig;
    escPosBase64: string;
    role: PrinterRole;
    terminalId?: string;
    jobType?: string;
    referenceId?: string;
    copies?: number;
    preferredPrinterId?: string;
}

export const resolveTerminalPrinter = (
    config: BusinessConfig,
    role: PrinterRole,
    terminalId?: string,
    preferredPrinterId?: string
): PrinterDevice | undefined => {
    const printers = eligiblePrinters(config.availablePrinters);
    if (preferredPrinterId) {
        const preferred = printers.find(p =>
            p.id === preferredPrinterId ||
            p.productionAreaId === preferredPrinterId
        );
        if (preferred) return preferred;
    }

    const terminal = (config.terminals || []).find(t => {
        const terminalConfig = (t.config || {}) as Record<string, any>;
        return t.id === terminalId ||
            terminalConfig.erpTerminalId === terminalId ||
            terminalConfig.terminalId === terminalId ||
            terminalConfig.localTerminalId === terminalId;
    }
    ) || (config.terminals || []).find(t => t.config?.currentDeviceId);
    const assignments = terminal?.config?.hardware?.printerAssignments || {};

    const assignedPrinterId =
        assignments[role] ||
        (role === 'TICKET' ? terminal?.config?.hardware?.receiptPrinterId : undefined);

    if (assignedPrinterId) {
        const assigned = printers.find(p => p.id === assignedPrinterId);
        if (assigned) return assigned;
    }

    const byType = printers.find(p => p.type === role);
    if (byType) return byType;

    if (role !== 'TICKET') {
        return printers.find(p => p.type === 'TICKET');
    }

    return printers[0];
};

export const PrintRouterService = {
    routeAndPrintZpl: async (config: BusinessConfig, printerId: string, dataBase64: string): Promise<void> => {
        const printer = eligiblePrinters(config.availablePrinters).find(item => item.id === printerId);
        if (!printer || !printer.address || !isZebraZd411UsbLabel(printer)) {
            throw new PrintOutputError('ZPL_USB_UNAVAILABLE');
        }
        await nativePrintBridge.printZpl({
            dataBase64,
            printerId,
            printerAddress: printer.address,
            connection: 'USB',
            role: 'LABEL',
        });
    },

    routeAndPrintHtml: async ({
        config,
        html,
        role,
        terminalId,
        jobType,
        referenceId,
        copies = 1,
        preferredPrinterId,
    }: RouteAndPrintParams): Promise<boolean> => {
        const printer = resolveTerminalPrinter(config, role, terminalId, preferredPrinterId);
        if (role === 'LABEL' && isZebraZd411UsbLabel(printer)) {
            throw new PrintOutputError('ZPL_REGENERATE_LABEL');
        }
        if (!printer) {
            if (nativePrintBridge.isAvailable()) {
                return nativePrintBridge.printHtml({
                    html,
                    role,
                    jobType,
                    referenceId,
                    copies,
            }, isAndroidNativePrintRuntime());
            }
            if (isAndroidNativePrintRuntime()) throw new PrintOutputError('PRINTER_NOT_FOUND');
            return false;
        }

        if (nativePrintBridge.isAvailable()) {
            const nativePrinted = await nativePrintBridge.printHtml({
                html,
                printerId: printer.id,
                printerName: printer.name,
                printerAddress: printer.address,
                connection: printer.connection,
                role,
                jobType,
                referenceId,
                copies,
            }, isAndroidNativePrintRuntime());
            if (nativePrinted) return true;
        }

        if (isAndroidNativePrintRuntime()) {
            throw new PrintOutputError('PRINTER_NOT_FOUND');
        }

        return LocalPrintAgentService.sendHtmlJob({
            html,
            printerId: printer.id,
            printerName: printer.name,
            printerAddress: printer.address,
            connection: printer.connection,
            role,
            jobType,
            referenceId,
            copies,
        });
    },

    routeAndPrintEscPos: async ({
        config,
        escPosBase64,
        role,
        terminalId,
        jobType,
        referenceId,
        copies = 1,
        preferredPrinterId,
    }: RouteAndPrintEscPosParams): Promise<boolean> => {
        const printer = resolveTerminalPrinter(config, role, terminalId, preferredPrinterId);
        if (role === 'LABEL' && isZebraZd411UsbLabel(printer)) {
            throw new PrintOutputError('ZPL_REGENERATE_LABEL');
        }
        if (!printer) {
            if (nativePrintBridge.isAvailable()) {
                return nativePrintBridge.printEscPos({
                    dataBase64: escPosBase64,
                    role,
                    jobType,
                    referenceId,
                    copies,
            }, isAndroidNativePrintRuntime());
            }
            if (isAndroidNativePrintRuntime()) throw new PrintOutputError('PRINTER_NOT_FOUND');
            return false;
        }

        if (nativePrintBridge.isAvailable()) {
            const nativePrinted = await nativePrintBridge.printEscPos({
                dataBase64: escPosBase64,
                printerId: printer.id,
                printerName: printer.name,
                printerAddress: printer.address,
                connection: printer.connection,
                role,
                jobType,
                referenceId,
                copies,
            }, isAndroidNativePrintRuntime());

            if (nativePrinted) return true;
        }

        if (isAndroidNativePrintRuntime()) {
            throw new PrintOutputError('PRINTER_NOT_FOUND');
        }

        return LocalPrintAgentService.sendEscPosJob({
            dataBase64: escPosBase64,
            printerId: printer.id,
            printerName: printer.name,
            printerAddress: printer.address,
            connection: printer.connection,
            role,
            jobType,
            referenceId,
            copies,
        });
    },
};
