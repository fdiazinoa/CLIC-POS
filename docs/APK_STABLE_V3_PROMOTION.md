# Verificación de promoción V3 estable

Usar únicamente con el artefacto generado en modo `stable-v3`. Completar una copia de `qa/release-evidence.template.json` con observaciones reales y los datos adicionales siguientes.

- `buildMode` igual a `stable-v3`, `packageName` igual a `com.clicpos.app` y `apkPath` absoluto al archivo firmado.
- `stableV3`, `signedV3StableOptIn` e `idlePrefetch` como booleanos verdaderos. `downloadOrigin` debe ser el origen HTTPS canónico incorporado, sin barra final.
- `lastDistributedVersionCode` entero comprobado en el registro de distribución, como mínimo 1844 y menor que el código a evaluar. El control local compara este valor declarado y no consulta el registro remoto.

Con Android SDK disponible mediante ANDROID_HOME o ANDROID_SDK_ROOT y unzip en PATH, ejecutar `npm run qa:release-promote -- --evidence /ruta/absoluta/evidencia.json`. Se verifican la baseline oficial, métricas, contratos, dispositivos, hash, firma, paquete, versión, manifiesto firmado e inventario de archivos web. Conservar el reporte junto con la evidencia. Una comprobación satisfactoria no publica ni instala la APK. El modo candidato y el canario siguen excluidos.
