@echo off
REM ============================================================
REM  Sistema de Gestion de Llaves FCEA
REM  ACTUALIZAR DATOS - Pendrive de RESCATE (custodia jefes)
REM  ------------------------------------------------------------
REM  Refresca la FOTO de datos reales en ESTE pendrive.
REM    * Se corre en el MONITOR (con el sistema prendido).
REM    * NO detiene el servidor ni corta el servicio (downtime = 0).
REM    * NO modifica los datos de produccion (solo COPIA la base).
REM    * Copia SOLO los datos del negocio (liviano, pocos MB):
REM        incluye  data.db / data.db-wal / data.db-shm / storage
REM        excluye  logs.db* / _backups_arranque / _backup_logsdb* / data.db.bak_*
REM  ------------------------------------------------------------
REM  Autosuficiente: la logica va en un .ps1 TEMPORAL que se crea
REM  en %TEMP%, se ejecuta y se borra. En el pendrive solo existe
REM  este .bat (no deja archivos sueltos).
REM ============================================================
title FCEA - Actualizar datos del pendrive de RESCATE

REM Raiz del pendrive SIN barra final.
set "ROOT=%~dp0"
if "%ROOT:~-1%"=="\" set "ROOT=%ROOT:~0,-1%"

REM --- Generar el script temporal de trabajo ---
set "PS=%TEMP%\fcea_actualizar_datos_%RANDOM%.ps1"
> "%PS%" echo $ErrorActionPreference='Stop'
>>"%PS%" echo $root = $env:FCEA_ROOT
>>"%PS%" echo $dest = Join-Path $root 'sistema-llaves-fcea\pocketbase\pb_data'
>>"%PS%" echo $pbdir= Join-Path $root 'sistema-llaves-fcea\pocketbase'
>>"%PS%" echo $sello= Join-Path $root 'ULTIMO_REFRESCO_DE_DATOS.txt'
>>"%PS%" echo $logDir=Join-Path $root '_RESULTADOS'
>>"%PS%" echo New-Item -ItemType Directory -Force -Path $logDir ^| Out-Null
>>"%PS%" echo $log = Join-Path $logDir ('LOG_ACTUALIZAR_'+$env:COMPUTERNAME+'_'+(Get-Date -Format 'yyyy-MM-dd_HHmm')+'.log')
>>"%PS%" echo try { Start-Transcript -Path $log -Force ^| Out-Null } catch {}
>>"%PS%" echo function Ok($m){ Write-Host $m -ForegroundColor Green }
>>"%PS%" echo function Info($m){ Write-Host $m -ForegroundColor Cyan }
>>"%PS%" echo function Die($m){ Write-Host ''; Write-Host ('[ERROR] '+$m) -ForegroundColor Red; try{Stop-Transcript ^| Out-Null}catch{}; exit 1 }
>>"%PS%" echo Write-Host '============================================================' -ForegroundColor Yellow
>>"%PS%" echo Write-Host '  ACTUALIZAR DATOS - Pendrive de RESCATE FCEA' -ForegroundColor Yellow
>>"%PS%" echo Write-Host '============================================================' -ForegroundColor Yellow
>>"%PS%" echo Info ('  PC       : '+$env:COMPUTERNAME+'   ('+(Get-Date -Format 'yyyy-MM-dd HH:mm')+')')
>>"%PS%" echo Info ('  Pendrive : '+$root)
>>"%PS%" echo Info ('  Destino  : '+$dest)
>>"%PS%" echo Write-Host ''
>>"%PS%" echo Write-Host '  Ultimo respaldo guardado en este pendrive:' -ForegroundColor Magenta
>>"%PS%" echo if (Test-Path $sello) { Get-Content $sello ^| Where-Object { $_ -match 'Fecha/hora' } ^| ForEach-Object { Write-Host ('    '+$_) -ForegroundColor Magenta } } else { Write-Host '    (todavia no se corrio ACTUALIZAR DATOS en este pendrive)' -ForegroundColor Magenta }
>>"%PS%" echo Write-Host ''
>>"%PS%" echo if (-not (Test-Path $pbdir)) { Die 'Este .bat debe ejecutarse DESDE el pendrive de RESCATE (no existe sistema-llaves-fcea\pocketbase).' }
>>"%PS%" echo $cands = @('C:\ProgramData\FCEA-Sistema-Llaves\pb_data','C:\sistema-llaves-fcea\pocketbase\pb_data')
>>"%PS%" echo $src = $null
>>"%PS%" echo foreach ($c in $cands) { if (Test-Path (Join-Path $c 'data.db')) { $src = $c; break } }
>>"%PS%" echo if (-not $src) { Die 'No se encontro la base del Monitor (data.db). Confirme que esta en el MONITOR VIGILANCIA y el sistema prendido.' }
>>"%PS%" echo Info ('[1/4] Base del Monitor: '+$src)
>>"%PS%" echo $tmp = Join-Path $pbdir 'pb_data.tmp'
>>"%PS%" echo if (Test-Path $tmp) { Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue }
>>"%PS%" echo New-Item -ItemType Directory -Force -Path $tmp ^| Out-Null
>>"%PS%" echo Info '[2/4] Copiando SOLO los datos del negocio (sin logs ni backups viejos)...'
>>"%PS%" echo ^& robocopy $src $tmp /E /XF logs.db logs.db-wal logs.db-shm data.db.bak_* /XD backups _backups_arranque _backup_logsdb* .pb_temp_to_delete /R:1 /W:1 /NFL /NDL /NJH /NJS /NP ^| Out-Null
>>"%PS%" echo $rc = $LASTEXITCODE
>>"%PS%" echo if ($rc -ge 8) { Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue; Die ('robocopy fallo (codigo '+$rc+'). No se toco el respaldo anterior.') }
>>"%PS%" echo if (-not (Test-Path (Join-Path $tmp 'data.db'))) { Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue; Die 'La copia no contiene data.db. Abortado (no se toco el respaldo anterior).' }
>>"%PS%" echo $mb = [math]::Round(((Get-ChildItem $tmp -Recurse -File -Force ^| Measure-Object Length -Sum).Sum)/1MB,2)
>>"%PS%" echo Ok ('      Copiado OK ('+$mb+' MB).')
>>"%PS%" echo Info '[3/4] Reemplazando la foto anterior...'
>>"%PS%" echo if (Test-Path $dest) { Remove-Item $dest -Recurse -Force -ErrorAction SilentlyContinue }
>>"%PS%" echo Rename-Item -Path $tmp -NewName 'pb_data'
>>"%PS%" echo if (-not (Test-Path (Join-Path $dest 'data.db'))) { Die 'No quedo data.db en el destino tras el reemplazo.' }
>>"%PS%" echo Ok '      Foto de datos actualizada en el pendrive.'
>>"%PS%" echo Info '[4/4] Sellando fecha...'
>>"%PS%" echo $txt = @('Ultimo refresco de datos reales al pendrive de RESCATE','-----------------------------------------------------',('Fecha/hora : '+(Get-Date -Format 'yyyy-MM-dd HH:mm')),('PC origen  : '+$env:COMPUTERNAME),'Metodo     : copia directa de la base (SIN cortar el servicio)','Contenido  : foto completa (llaves, objetos, autorizaciones,','             usuarios, vigilantes, agenda, historial, etc.)') -join [Environment]::NewLine
>>"%PS%" echo Set-Content -Path $sello -Value $txt -Encoding UTF8
>>"%PS%" echo Write-Host ''
>>"%PS%" echo Write-Host '============================================================' -ForegroundColor Green
>>"%PS%" echo Ok '  LISTO. El pendrive de RESCATE tiene la foto de datos de hoy.'
>>"%PS%" echo Ok '  No se corto el servicio y no se toco la base de produccion.'
>>"%PS%" echo Write-Host '============================================================' -ForegroundColor Green
>>"%PS%" echo try { Stop-Transcript ^| Out-Null } catch {}
>>"%PS%" echo exit 0

REM --- Ejecutar el script temporal pasando la raiz por variable de entorno ---
set "FCEA_ROOT=%ROOT%"
powershell -NoProfile -ExecutionPolicy Bypass -File "%PS%"
set "RC=%ERRORLEVEL%"

REM --- Borrar el script temporal (no deja rastro) ---
del "%PS%" >nul 2>&1

echo.
echo ============================================================
if "%RC%"=="0" (
  echo  RESULTADO: OK  ^(codigo 0^)
) else (
  echo  RESULTADO: HUBO UN PROBLEMA  ^(codigo %RC%^)
  echo  Revise el LOG en la carpeta:  %~dp0_RESULTADOS
)
echo ============================================================
echo.
echo  Esta ventana NO se cierra sola. Cuando termine de leer,
echo  presione una tecla para cerrar.
pause >nul
exit /b %RC%


