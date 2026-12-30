# mcp-carpool

[![npm](https://img.shields.io/npm/v/mcp-carpool)](https://www.npmjs.com/package/mcp-carpool)

[![CI](https://github.com/TosunDebug/mcp-carpool/actions/workflows/ci.yml/badge.svg)](https://github.com/TosunDebug/mcp-carpool/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Claude Code, Codex veya Cursor'un her oturumu, yerel MCP sunucularının her biri için ayrı bir kopya başlatır. On sunucuyla açık altı oturum, çalışan altmış sunucu demektir. mcp-carpool bu kopyaları gösterir ve oturumların tek kopyayı paylaşmasını sağlar.

[English](README.md) | Türkçe

Şu anda ne çalıştığını gör:

```sh
npx mcp-carpool
```

Gerçek bir bilgisayardaki çıktının bir bölümü:

```text
SERVER                            COPIES  MEMORY   OLDEST  STATUS
serena                            15      1.4 GB   1d 14h  keeps state
@playwright/mcp                   7       711 MB   1d 14h  keeps state
@modelcontextprotocol/server-pdf  3       522 MB   1d 16h  not known to keep state
@upstash/context7-mcp             2       118 MB   9h 13m  not known to keep state
```

Bu komut yalnız süreç listesini ve ajan ayar dosyalarını okur. Hiçbir şeyi değiştirmez, hiçbir şeyi kapatmaz. Node 20 veya üstü gerekir. Windows, macOS ve Linux'ta çalışır.

## Bir sunucuyu paylaş

Sunucunun ayar dosyandaki adını kullan:

```sh
npx mcp-carpool on context7
```

Bundan sonra açtığın oturumlar tek bir `context7` kullanır. Zaten açık olan oturumlar, sen kapatana kadar kendi kopyasını kullanmayı sürdürür.

Geri almak için:

```sh
npx mcp-carpool off context7
```

`off` özgün komutunu geri koyar. Arada o girdiyi başka bir şey değiştirmediyse dosya bayt bayt eski hâline döner.

```mermaid
flowchart LR
  subgraph Önce
    A1[oturum 1] --> S1[sunucu]
    A2[oturum 2] --> S2[sunucu]
    A3[oturum 3] --> S3[sunucu]
  end
  subgraph Sonra
    B1[oturum 1] --> C1[ara süreç] --> H[hub]
    B2[oturum 2] --> C2[ara süreç] --> H
    B3[oturum 3] --> C3[ara süreç] --> H
    H --> S[sunucu]
  end
```

## Ne kazandırır

Aynı sunucuyu kullanan beş istemcinin, doğrudan açılan beş istemciyle karşılaştırması. Ara süreçler ve hub dahil bütün süreçlerin toplam belleği:

| Sunucu | Doğrudan | Paylaşımlı | Sonraki istemcinin hazır olması |
| --- | --- | --- | --- |
| `@upstash/context7-mcp` | 1199 MB, 25 süreç | 386 MB, 16 süreç | doğrudan 3,7 sn, paylaşımlı 0,1 sn |
| `@modelcontextprotocol/server-everything` | 883 MB, 25 süreç | 321 MB, 16 süreç | doğrudan 2,7 sn, paylaşımlı 0,1 sn |

Tek istemcide paylaşım yaklaşık 50 MB **ek yük** getirir (247'den 294 MB'ye ve 180'den 230 MB'ye). Sunucu çok küçük değilse ikinci oturumdan itibaren kazandırır.

Değerler Windows 11 ve Node 24 üzerinde 6 turun ortancasıdır (tek istemcide 5 tur). Özel bellek ölçüldü, iki sunucu da `npx` ile başlatıldı. İlk istemci hızlanmaz. Kendi sunucunu ölçmek için bu depoyu klonlayıp `node bench/memory.mjs -- <komut>` çalıştır.

## Hangi sunucular paylaşılmalı

Yanıt verip unutan sunucuları paylaş: belge, arama, salt okunur API'ler.

Önceki çağıranın ne yaptığını hatırlayan sunucuları paylaşma: açık bir tarayıcı sayfası, etkin bir proje veya çalışan bir kabuk gibi. İki oturum aynı tarayıcıyı yönetmeye kalkar. `on`, adından tanıdıklarını reddeder: tarayıcı otomasyonu, dosya sistemi sunucuları, kabuklar ve REPL'ler, Serena, Blender, Desktop Commander, Sequential Thinking. Hepsini yakalayamaz. Bir sunucunun durum tutup tutmadığını bilmiyorsan dokunma.

Sunucun zaten HTTP üzerinden çalışabiliyorsa, bütün istemcileri o tek adrese bağlamak mcp-carpool olmadan aynı işi görür.

## Neler ayrı kalır

İki oturum, ancak şunların hepsi aynıysa bir süreci paylaşır:

- komut ve argümanları
- oturumun çalıştığı klasör
- o sunucunun `env` bölümünde yazılı değişkenlerin değerleri
- ajanın bağlanırken gönderdiği protokol sürümü ve istemci yetenekleri (MCP 2026-07-28'den itibaren bunlar her istekle geldiği için burada artık önemli değildir)

Yani bir proje başka bir projenin sunucusuna bağlanmaz. Sunucu için klasör önemli değilse klasörler arasında da paylaş:

```sh
npx mcp-carpool on context7 --any-folder
```

Sunucu zaten paylaşımdaysa önce `off` çalıştır.

Sunucu o zaman onu ilk başlatan oturumun klasöründe çalışır ve hiçbir oturumun çalışma klasörleri ona bildirilmez.

Örneğin `mcp-carpool on docs --env REGION --env PROFILE` komutu, ayar dosyasında tanımlı olmasalar bile bu değişkenlerden biri farklıysa oturumları ayrı tutar. Yalnızca adları yazın. Değerleri komuta eklemeyin. Paylaşım zaten açıksa önce `off` kullanın ve sonra istediğiniz tüm seçeneklerle yeniden açın. Bu adlar dışında ayarda belirtilmemiş değişkenler ilk oturumdan gelir.

## Komutlar

`mcp-carpool status [--client claude|codex|cursor] [--json]` sunucu başlatmadan ve dosya yazmadan yerel kayıtları inceler. Başlatıcı, paket bildirimi ve CLI giriş dosyasının varlığını kontrol eder. Sunucu sağlığını sınamaz. Yapılandırma hatasında, eksik veya erişilemeyen dosyada 1, geçersiz argümanda 2 döner. Paylaşmadan önce sunucu adlarını gözden geçirin.

| Komut | Etkisi |
| --- | --- |
| `mcp-carpool` | MCP sunucu kopyalarını, belleklerini ve yaşlarını listeler. Betikler için `--json` |
| `mcp-carpool on <sunucu>` | Sunucuyu paylaşıma alır |
| `mcp-carpool off <sunucu>` | Özgün girdiyi geri koyar |
| `mcp-carpool run -- <komut> [argümanlar]` | Paylaşılan girdinin çalıştırdığı komut. Desteklenmeyen istemcide elle kullan |

| Seçenek | Etkisi |
| --- | --- |
| `--dry-run` | `on`, `off`: ne değişeceğini gösterir, hiçbir şey yazmaz |
| `--refresh` |  `on`: mevcut paylaşımın yerel kopyasını günceller. Aynı sürümde ayar dosyasını değiştirmeden yeniden kurar. |
| `--client <claude\|cursor\|codex>` | `on`, `off`: yalnız bu istemcinin ayarları |
| `--file <yol>` | `on`, `off`: yalnız bu ayar dosyası. Proje dosyalarında `on` için gereklidir |
| `--any-folder` | `on`, `run`: klasörler arasında paylaşır |
| `--force` | `on`: durum tuttuğu bilinen sunucuyu da paylaşır |
| `--env <AD>` | `on`, `run`: bu değişkenin değeri farklı olan oturumları ayrı tutar |

Bildiği ayar dosyaları: `~/.claude.json` (kullanıcı ve proje bazında), `.mcp.json`, `~/.cursor/mcp.json`, `.cursor/mcp.json` ve `~/.codex/config.toml`. Proje dosyaları bulunduğun klasörde aranır. `CLAUDE_CONFIG_DIR` ve `CODEX_HOME` dikkate alınır. Claude Code eklentisinden gelen sunucular listelenir, ama `on` onları değiştiremez.

`.mcp.json` ve `.cursor/mcp.json` çoğu zaman depoya commit edilir, paylaşılan girdi ise bilgisayarındaki bir yolu içerir. Bu yüzden `on`, dosyayı `--file` ile belirtmediğin sürece onlara dokunmaz. Sonucu commit etme.

## Nasıl çalışır

`on` yalnız o girdinin `command` ve `args` değerlerini değiştirir ve girdi npx önbelleğine bağlı kalmasın diye mcp-carpool'u `~/.mcp-carpool/<sürüm>/` altına kopyalar. Ajan bundan sonra sunucu yerine küçük bir ara süreç başlatır. İlk ara süreç arka planda bir hub açar, hub gerçek sunucuyu başlatır, sonraki ara süreçler aynı hub'a bağlanır.

Hub her isteğe yeni bir kimlik verir ve yanıtı soran oturuma geri gönderir. İlerleme bildirimleri, iptaller, kaynak abonelikleri ve sunucudan gelen istekler de aynı biçimde yönlendirilir. Sunucu bir şey sorarsa ve hub bunun hangi oturumla ilgili olduğunu bilemezse, sunucuya hata döner.

Son oturum ayrıldıktan 60 saniye sonra hub sunucuyu kapatır. Kurulacak bir servis yoktur, bilgisayarla birlikte hiçbir şey başlamaz.

`initialize` el sıkışması olan MCP sürümlerini ve artık bu adımı içermeyen 2026-07-28 sürümünü destekler.

## Güvenlik

- Ağ portu açmaz. Ara süreçlerle hub, Windows'ta adlandırılmış kanal, diğerlerinde özel klasördeki bir Unix soketi üzerinden konuşur.
- Mesaj gönderilmeden önce iki taraf da `~/.mcp-carpool/key` içindeki rastgele anahtarı bildiğini kanıtlar.
- mcp-carpool hiçbir yere veri göndermez: telemetri ve güncelleme denetimi yoktur.
- Tarama paket adlarını yazar. Komut satırlarını ve değişken değerlerini yazmaz, çünkü bunlarda çoğu zaman token bulunur.
- Senin kullanıcınla çalışan her program dosyalarını okuyabilir, dolayısıyla bu anahtarı da okuyabilir. mcp-carpool başka kullanıcılara karşı korur, kendi çalıştırdığın yazılıma karşı değil.

## Sınırlar

- Günlük düzeyi sunucu süreci başına tek ayardır. Bir oturum değiştirirse hepsi için değişir.
- Eski protokol sürümlerinde, tek bir isteğe bağlanamayan günlük mesajı bağlı bütün oturumlara gider.
- Sunucu çalışma klasörlerini sorarsa o klasördeki oturumlardan biri hepsi adına yanıt verir. Sonradan bir oturumda eklediğin klasörler sunucuya ulaşmayabilir.
- Sunucu MCP görevlerini destekliyorsa, onu paylaşan oturumlar birbirinin görevlerini listeleyebilir.
- Sunucunun stderr çıktısı bağlı bütün oturumlara gider.
- Bekleyen mesaj varken girdisini 60 saniye okumayan sunucu takılmış sayılır ve kapatılır.
- Windows'ta sunucunun kendi başlattığı bir süreç, onunla sunucu komutu arasındaki süreç (örneğin `npx` altında) çoktan kapanmışsa geride kalabilir.
- Sunucunun süreçlerinin tümü kapatılamazsa nedeni `~/.mcp-carpool/hub.log` dosyasına yazılır.
- Paylaşılan sunucu çökerse onu kullanan bütün oturumlar bağlantıyı kaybeder ve yeniden bağlanmak zorundadır.
- İstemciye soru soran sunucu (sampling, elicitation), hub sorunun hangi oturumla ilgili olduğunu bilebildiği sürece yanıt alır. Soruya yol açan oturum tam o sırada kapandıysa soru, yanıt bekleyen başka bir oturuma ulaşabilir.
- Cursor'un `envFile` alanını kullanan girdiler ve bazı seyrek TOML yazımları reddedilir. Bu durumda elle yazacağın satırlar gösterilir.
- `node`, ajanının kullandığı PATH üzerinde olmalıdır.
- Mevcut paylaşımı güncellemek için önce `npx mcp-carpool@latest on docs --refresh --dry-run` çalıştırın. Değişikliği uygulamak için `--dry-run` seçeneğini kaldırın. Bu komut mevcut ayarları ve sunucu argümanlarını korur. Yeni yolu görmek için istemciyi yeniden başlatın. Paylaşım ayarlarını değiştirmek için `off` ve ardından istediğiniz seçeneklerle `on` kullanın.

Her şeyi kaldırmak için paylaşılan her sunucuda `off` çalıştır, oturumlarını kapat ve `~/.mcp-carpool` klasörünü sil.

## Benzer araçlar

- [mcp-mux](https://github.com/thebtf/mcp-mux) aynı işi Go ile, bütün sunucular için tek bir arka plan süreciyle yapar.
- [mcp-daemon-diet](https://github.com/tonydzi/mcp-daemon-diet), sunucuları elle HTTP'ye taşımak için bir tariftir.
- [docker mcp gateway](https://github.com/docker/mcp-gateway), sunucuları tek bir geçidin arkasında konteynerlerde çalıştırır.

Bunlardan kod alınmadı.

## Ücretli tamamlayıcı

[MCP Diff](https://tools.webboss.com.tr/tr/tools/mcp-diff) bu projeden ayrı, ücretli bir üründür. İki tools/list çıktısını veya 20 cihazın MCP ayarını karşılaştır. Satış henüz açılmadı. Bu depo ücretsiz ve MIT lisanslı kalır.

## Lisans

[MIT](LICENSE)
