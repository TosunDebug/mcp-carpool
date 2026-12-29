# Changelog

## 0.3.0

### English

Run `mcp-carpool status [--client claude|codex|cursor] [--json]` to inspect local entries without starting servers or writing files. It checks the shim, manifest and CLI entry file, but does not test server health. Exit 1 means a configuration error or missing or inaccessible files. Exit 2 means invalid arguments. Review server names before sharing output.

### Türkçe

`mcp-carpool status [--client claude|codex|cursor] [--json]` sunucu başlatmadan ve dosya yazmadan yerel kayıtları inceler. Başlatıcı, paket bildirimi ve CLI giriş dosyasının varlığını kontrol eder. Sunucu sağlığını sınamaz. Yapılandırma hatasında, eksik veya erişilemeyen dosyada 1, geçersiz argümanda 2 döner. Paylaşmadan önce sunucu adlarını gözden geçirin.

## 0.2.0

### English

- Update an existing local shim with `on --refresh` without changing its options.
- `on --env NAME` can separate sessions by inherited settings. Pass it once per variable. Existing configuration keys are retained. Only names are added to the command.

### Türkçe

- Mevcut yerel paylaşımı `on --refresh` ile ayarları değiştirmeden güncelleyin.
- `on --env AD` ile oturumları devraldıkları ortam ayarlarına göre ayırabilirsiniz. Her değişken için seçeneği bir kez kullanın. Mevcut ayar anahtarları korunur. Komuta yalnızca değişken adları eklenir.
