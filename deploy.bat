@echo off
echo ===================================
echo   جاري رفع التحديثات وإعادة التشغيل
echo ===================================

:: إضافة جميع الملفات المعدلة
git add .
if errorlevel 1 goto :error

:: لا تنشئ commit فارغًا إذا لم توجد تغييرات
git diff --cached --quiet
if errorlevel 2 goto :error
if errorlevel 1 (
    git commit -m "Auto Update Bot %date% %time%"
    if errorlevel 1 goto :error
)

:: رفع الكود إلى GitHub
git push origin main
if errorlevel 1 goto :error

echo ===================================
echo   تم رفع الكود إلى GitHub فقط.
echo   لتحديث الخادم، اتبع خطوات README.md.
echo ===================================
goto :end

:error
echo ===================================
echo   فشل رفع الكود. راجع رسالة الخطأ أعلاه.
echo ===================================

:end
pause
