export function fiscalClockNotice(allocation?: string | null, lease?: string | null) {
    const errors = [allocation, lease];
    if (errors.some(code => code === 'DEVICE_TOKEN_INVALID' || code === 'FISCAL_DEVICE_TOKEN_INVALID')) {
        return { reauthorize: true, text: 'El ERP rechazó la credencial del dispositivo (DEVICE_TOKEN_INVALID). Reautoriza esta terminal para confirmar la fecha fiscal.' };
    }
    if (errors.includes('OFFLINE_FISCAL_PREPARATION_TIMEOUT')) {
        return { reauthorize: false, text: 'El ERP tardó demasiado en responder. Comprueba la conexión y reintenta la sincronización.' };
    }
    if (errors.includes('OFFLINE_FISCAL_BINDING_CHANGED')) {
        return { reauthorize: false, text: 'Cambió la vinculación de la reserva fiscal. Verifica la terminal en Ajustes y vuelve a sincronizar.' };
    }
    return { reauthorize: false, text: 'Conecta la caja al ERP para actualizar la fecha fiscal antes de cobrar.' };
}
