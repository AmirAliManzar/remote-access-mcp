# Remote Access MCP

Remote Access MCP یک سرور [MCP](https://modelcontextprotocol.io) خودمیزبان است که یک کلاینت هوش مصنوعی را به **یک ماشین تحت کنترل خودتان** وصل می‌کند. کلاینت به‌جای یک نشست خام SSH، مجموعه‌ای از ابزارهای مشخص برای فایل‌ها، اجرای دستور، Git، سرویس‌ها، دیتابیس و عیب‌یابی در اختیار دارد. شما تعیین می‌کنید هر توکن به کدام ابزارها و مسیرها دسترسی داشته باشد.

می‌توانید آن را روی لپ‌تاپ، سرور خانگی، VM ابری یا ماشین build نصب کنید. هر gateway فقط یک ماشین را مدیریت می‌کند.

[![npm](https://img.shields.io/npm/v/remote-access-mcp.svg)](https://www.npmjs.com/package/remote-access-mcp)
[![CI](https://github.com/AmirAliManzar/remote-access-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/AmirAliManzar/remote-access-mcp/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A522.12-339933)

## یک کار واقعی

تست‌های یک پروژه روی ماشین توسعه شکست خورده‌اند و کلاینت MCP به همان ماشین وصل است. از کلاینت می‌خواهید:

> تست‌های checkout بعد از تغییر آخر fail می‌شوند. خطا را بازتولید کن، علتش را پیدا کن، اصلاحش کن و دوباره تست‌های checkout و order را اجرا کن.

اگر توکن به مسیر مخزن دسترسی نوشتن داشته باشد و shell برایش روشن باشد، کلاینت می‌تواند فایل تست و سورس را بخواند، تست را اجرا کند، کد خروج و stderr واقعی را ببیند، تغییر را اعمال کند و تست‌ها را دوباره اجرا کند. هر فراخوانی ابزار با سیاست همان توکن سنجیده و در audit ثبت می‌شود. یک توکن read-only یا توکنی که هیچ مسیر مجازی ندارد نمی‌تواند این کار را انجام دهد.

همین gateway برای خواندن لاگ سرور، بررسی دیتابیس، ساخت فایل، اجرای build و کارهای مشابه هم استفاده می‌شود. محدودهٔ کار مدل را توکنی تعیین می‌کند که به آن می‌دهید، نه کلاینت.

## ساختار

```text
کلاینت MCP (Claude، ChatGPT، Grok، Qwen، …)
        │  HTTPS + MCP
        ▼
تونل یا reverse proxy شما
        ▼
gateway (Node.js، روی یک پورت محلی)
  احراز هویت توکن · مسیرها و scopes · read-only · approval · audit
        │
        ├─ فایل‌ها        ├─ shell، job پس‌زمینه و زمان‌بندی
        ├─ Git و دیتابیس  ├─ سرویس‌ها، لاگ‌ها، پکیج‌ها
        └─ پلاگین‌ها و یکپارچه‌سازی‌های اختیاری
        ▼
همان ماشینی که نصب کرده‌اید
```

gateway هم Streamable HTTP (با session و بدون session) و هم SSE قدیمی‌تر را پشتیبانی می‌کند. اگر توکن در مسیر URL باشد، مسیرهای `/<token>/mcp` و `/<token>/sse` فعال‌اند. اگر از هدر `Authorization: Bearer <token>` استفاده کنید، `/mcp` و `/sse` هم کار می‌کنند. alias قدیمی `/mcp` بعد از تغییر `mcp_path` حفظ می‌شود.

## پیش‌نیاز و پشتیبانی

**Node.js نسخهٔ 22.12 یا بالاتر** لازم است. CI روی لینوکس و ویندوز با Node 22 و 24 و روی مک با Node 22 اجرا می‌شود.

| سیستم | Gateway و سرویس | شل‌ها |
|---|---|---|
| لینوکس glibc (Debian/Ubuntu و مشتقات) | foreground، یونیت systemd، vhost اختیاری nginx | bash، zsh، fish، sh، dash، ksh در صورت نصب |
| macOS | foreground، launchd per-user | bash، zsh، fish، sh، dash، ksh در صورت نصب |
| Windows 10/11/Server | foreground، Scheduled Task در ورود کاربر | PowerShell 7 (`pwsh`)، Windows PowerShell 5.1 (`powershell`)، `cmd.exe` |

در `shell: "auto"` روی لینوکس/مک به ترتیب bash، zsh، sh، dash، ksh و fish انتخاب می‌شود؛ روی ویندوز pwsh، PowerShell 5.1 و cmd. اگر شل را صریح نام ببرید، فقط همان اجرا می‌شود یا خطا می‌گیرید؛ هرگز بی‌صدا به شل دیگری سوییچ نمی‌کند.

## نصب

### npm

```bash
npm install -g remote-access-mcp
ramcp --version
```

دو فرمان `ramcp` و `remote-access-mcp` نصب می‌شوند. نصب پیش‌فرض دو یکپارچه‌سازی اختیاری Context7 و Codebase Memory را هم می‌آورد. برای نصب سبک‌تر:

```bash
npm install -g remote-access-mcp --omit=optional
```

برای به‌روزرسانی بعدی `ramcp update` یا `npm install -g remote-access-mcp@latest` را اجرا کنید. `ramcp update --dry-run` فقط نسخه‌ها را نشان می‌دهد.

### لینوکس و macOS

```bash
curl -fsSL https://raw.githubusercontent.com/AmirAliManzar/remote-access-mcp/main/install.sh | bash
```

اگر Node 22.12 یا بالاتر وجود داشته باشد از همان استفاده می‌شود. در غیر این صورت آرشیو رسمی Node 22 LTS از nodejs.org (یا `NODE_MIRROR`) دانلود و SHA-256 آن با فایل رسمی مقایسه می‌شود. برای root در `/usr/local` و برای کاربر عادی در `~/.local` نصب می‌شود. اگر npm prefix سیستمی قابل نوشتن نباشد، پکیج بدون sudo در `~/.local` نصب می‌شود. در نصب تازه Node، بسته در همان prefixی نصب می‌شود که `node` و `npm` در آن symlink شده‌اند؛ بنابراین `~/.local/bin/ramcp` ساخته می‌شود و در شل‌های جدیدی که این مسیر در PATH دارند در دسترس است. راهنمای `export PATH` یا `fish_add_path` نیز چاپ می‌شود.

متغیرهای مفید: `RAMCP_PACKAGE_SPEC` (مثلاً یک فایل tgz محلی)، `NODE_VERSION_LINE` (پیش‌فرض 22) و `NODE_MIRROR`.

### ویندوز

```powershell
Invoke-WebRequest https://raw.githubusercontent.com/AmirAliManzar/remote-access-mcp/main/install.ps1 -OutFile install.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
```

با Windows PowerShell 5.1 و PowerShell 7 کار می‌کند. اگر Node 22.12+ نباشد، zip رسمی Node 22 LTS را در پروفایل کاربر دانلود، checksum را بررسی و پکیج را در npm prefix کاربر نصب می‌کند و مسیر لازم برای PATH را چاپ می‌کند. به administrator نیاز ندارد. `-Package` پکیج یا tgz مشخص را نصب می‌کند و `-NodeLine` خط LTS را تغییر می‌دهد.

نصب‌کننده‌ها هیچ‌کدام gateway را init، start یا در اینترنت expose نمی‌کنند.

## شروع سریع

این دستورها را روی ماشینی اجرا کنید که agent باید با آن کار کند:

```bash
ramcp init
ramcp policy allow ~/Projects/my-app
ramcp policy shell on
ramcp tunnel --provider cloudflare
```

دستور `tunnel` در foreground می‌ماند و آدرس عمومی و connector را چاپ می‌کند؛ تا وقتی از آن استفاده می‌کنید آن را باز نگه دارید. در ترمینال دیگر:

```bash
ramcp url       # آدرس کامل connector همراه با توکن
ramcp status    # endpoint زنده، سرویس و خلاصهٔ سیاست
ramcp doctor    # بررسی config، endpoint، شل‌ها، تونل و audit
```

آدرس `ramcp url` را در بخش custom connector کلاینت MCP وارد کنید. کلاینتی که هدر HTTP می‌فرستد می‌تواند آدرس پایه را با `Authorization: Bearer <token>` استفاده کند تا توکن در URL نیاید. کلاینتی که خودکار SSE قدیمی را انتخاب می‌کند با `/<token>/sse` کار می‌کند.

توکن اولیه هیچ مسیری ندارد و shell آن خاموش است. اگر اتصال برقرار شد اما کلاینت فایل‌ها را نمی‌بیند، اول همین را بررسی کنید.

## رابط متنی TUI

در ترمینال واقعی و با اندازهٔ حداقل 88 ستون در 30 سطر، فرمان `ramcp` را بدون آرگومان اجرا کنید. TUI از همان پوشهٔ تنظیمات کاربر و همان CLI استفاده می‌کند.

- **اجرای اول:** سه مرحله دارد: مسیر مجاز → نوع اتصال → شروع یا باز کردن داشبورد. گزینه‌های اتصال شامل Local، Auto، Tailscale Funnel/Serve، Cloudflare، Pinggy، localhost.run، NPort و Direct HTTP است. لغو پیش از تکمیل هیچ فایلی نمی‌نویسد.
- **داشبورد:** زنده بودن پردازه، PID، endpoint عمومی جاری، تعداد توکن، وضعیت audit و آدرس محلی را نشان می‌دهد. کادر PUBLIC ENDPOINT آدرس پایه است؛ برای آدرس کامل connector از `ramcp url` استفاده کنید.
- **Server:** نصب‌بودن systemd، launchd و Scheduled Task را تشخیص می‌دهد. سرویس را start/restart/stop می‌کند، وضعیت را نشان می‌دهد و اگر سرویسی نصب نیست gateway را در پس‌زمینه اجرا یا متوقف می‌کند. شروع gateway یا تونل detached است؛ صفحهٔ عملیات پس از آماده شدن endpoint به داشبورد برمی‌گردد و UI قفل نمی‌شود.
- **Connection:** همان گزینه‌های CLI و Direct HTTP. اگر gateway در حال اجرا باشد اول باید آن را متوقف کنید.
- اگر Tailscale نصب نباشد، گزینه‌های Tailscale با برچسب unavailable نشان داده می‌شوند و انتخاب‌شان راهنمای نصب، ورود، فعال‌کردن MagicDNS، گواهی HTTPS و Funnel را نمایش می‌دهد. Auto و Cloudflare Quick Tunnel به Tailscale نیاز ندارند. اگر تونل شکست بخورد، خطای provider در یک کادر کامل نمایش داده می‌شود و gateway نیمه‌کارهٔ محلی متوقف می‌شود تا فوراً بتوانید دوباره تلاش کنید.
- **Access:** توکن‌ها را با تعداد مسیر و وضعیت shell نشان می‌دهد و می‌تواند یک توکن جدید بسازد. secret توکن جدید تا وقتی Enter نزنید روی همان صفحه دیده می‌شود؛ توکن‌های قبلی پوشیده می‌مانند. نقش‌ها، scopes و allowlist را از CLI تنظیم کنید.
- **System:** اجرای `ramcp update`، تشخیص‌های محلی و توضیح محل لاگ‌ها.
- با `q` یا Ctrl+C خارج شوید. در لینوکس، عملیات سرویس که root می‌خواهد به‌جای درخواست رمز sudo، فرمان دقیق `sudo ramcp …` را نشان می‌دهد.

gatewayهایی که با TUI در پس‌زمینه اجرا می‌شوند خروجی را به `gateway.log` در پوشهٔ تنظیمات اضافه می‌کنند. در صورت شکست شروع، بخشی از لاگ تازه، کد خروج و یک Report ID نمایش داده می‌شود.

## توکن‌ها و مجوزها

هر توکن می‌تواند این محدودیت‌ها را داشته باشد:

- مسیرهای مجاز و مسیرهای ممنوع (ممنوع بر مجاز مقدم است؛ مسیرها قبل از بررسی از symlinkها resolve می‌شوند)
- گروه‌های ابزار یا همهٔ ابزارها
- shell روشن/خاموش، allowlist فایل‌های اجرایی و حالت `auto` یا `approval-required`
- read-only، سقف درخواست در دقیقه و تاریخ انقضا
- نقش `auditor`، `developer`، `deployer` یا `admin`

توکن اولیه `default` است؛ مسیر مجاز و shell ندارد. فقط چیزی را بدهید که لازم است:

```bash
ramcp policy allow ~/Projects/my-app
ramcp policy shell on
```

نمونهٔ کلاینت فقط‌خواندنی:

```bash
ramcp token add --name reviewer \
  --paths ~/Projects/my-app \
  --scopes filesystem,git,project \
  --read-only
```

`read_only` علاوه بر نوشتن فایل، shell، تغییر سرویس/پکیج، query دیتابیس، تغییر task و ابزارهای تغییردهندهٔ دیگر را رد می‌کند. `ramcp policy readonly on` کلید سراسری است و sessionهای باز را هم می‌بندد؛ بعد از تغییر سیاست، کلاینت باید دوباره وصل شود.

نمونهٔ توکنی که فقط چند برنامه را اجرا می‌کند:

```bash
ramcp token add --name builder \
  --paths ~/Projects/my-app \
  --scopes filesystem,shell,git,jobs,project \
  --shell \
  --commands npm,node,git \
  --rpm 60
```

`--commands` یک allowlist از نام فایل اجرایی است که برای هر دستور foreground، پس‌زمینه و زمان‌بندی‌شده بررسی می‌شود. وقتی allowlist فعال است، عملگرهای شل، substitution و دستورهای زنجیره‌ای رد می‌شوند. روشن‌کردن shell دسترسی مهمی است: دستورها با حساب کاربر سیستم‌عامل اجرا می‌شوند و sandbox مسیر فایل‌ها آن‌ها را محدود نمی‌کند. در صورت نیاز از حساب جدا، allowlist محدود یا approval استفاده کنید.

### تأیید دستی دستورها

```bash
ramcp token add --name assisted --shell --approval required --paths ~/Projects/my-app
```

در این حالت `run_command` به‌جای اجرای دستور یک approval ID برمی‌گرداند. تصمیم را از ترمینال اپراتور و بیرون از کلاینت AI بگیرید:

```bash
ramcp approvals list
ramcp approvals approve <id>
ramcp approvals reject <id>
```

هر approval یک بار مصرف می‌شود و به دستور، مسیر کاری و شل دقیق گره خورده است. توکن فقط approvalهای خودش را می‌بیند. ابزار `approval_decide` فقط برای توکن‌های دارای نقش `admin` یا `deployer` است؛ توکن عادی یا توکن دارای نقش محدودشده نمی‌تواند درخواست خودش را تأیید کند. jobهای پس‌زمینه، parallel و دستورهای زمان‌بندی‌شده در حالت `approval-required` اجرا نمی‌شوند؛ برای این توکن‌ها از `run_command` تأییدشده استفاده کنید.

فهرست کامل گروه‌ها را `ramcp scopes` نشان می‌دهد. نمونه‌ها: `filesystem`، `shell`، `git`، `jobs`، `schedule`، `automation`، `project`، `planning`، `services`، `packages`، `database`، `sqlite`، `http`، `browser`، `diagnostics`، `infrastructure`، `changes`، `security`، `plugins`، `approvals`، `transfer`.

```bash
ramcp token list
ramcp token show [id-or-name] --full
ramcp token rotate [id-or-name]
ramcp token revoke <id-or-name>     # بدون شناسه یا نام اجرا نمی‌شود
```

نام تکراری، نقش ناشناخته، محدودیت rpm نامعتبر، تاریخ انقضای نامعتبر یا گذشته، حالت approval نامعتبر و scope ناشناخته قبل از ذخیره رد می‌شوند. چرخش یا حذف توکن از درخواست بعدی اعمال می‌شود و تغییر تنظیمات sessionهای stateful باز را می‌بندد.

## اجرای دستورها و شل‌ها

`run_command`، `run_background`، `run_parallel` و `schedule_command` پارامتر اختیاری `shell` دارند:

`auto` (پیش‌فرض)، `bash`، `zsh`، `fish`، `sh`، `dash`، `ksh`، `pwsh`، `powershell`، `cmd`.

کد خروج واقعی، stdout و stderr برگردانده می‌شود و خروجی UTF-8 است. PowerShell دستور را به‌صورت UTF-16LE منتقل و خروجی را UTF-8 می‌کند. `cmd.exe` یک batch موقت UTF-8 با code page 65001 اجرا می‌کند تا محدودیت طول command line و مشکل یونیکد پیش نیاید. روی POSIX هر فرمان گروه پردازهٔ جدا دارد و timeout یا cancel کل آن گروه را می‌کشد. در ویندوز `taskkill /T /F` کل درخت پردازه‌ها را پایان می‌دهد. approval به همان شل درخواستی مقید است.

درخواست شلی که روی آن سیستم پشتیبانی نمی‌شود خطای واضح می‌دهد؛ مثلاً `cmd` روی لینوکس یا `fish` روی ماشینی که fish ندارد. `ramcp doctor` شل پیش‌فرض و همهٔ شل‌های شناسایی‌شده را نشان می‌دهد و `system_info` همین اطلاعات را از MCP برمی‌گرداند.

## jobها، زمان‌بندی و automation

- **jobها:** `run_background` و `run_parallel` شناسهٔ job می‌دهند. `job_status`، `job_output`، `job_list` و `job_cancel` فقط برای همان توکن مالک کار می‌کنند. تعداد workerها محدود است، خروجی سقف دارد، متادیتا ذخیره می‌شود، retry محدود و timeout هر job قابل تنظیم است. درخواست cancel قبل از ارسال signal ثبت می‌شود تا نتیجهٔ SIGKILL یا `taskkill` ویندوز به‌اشتباه retry نشود. خروجی job توسط فشرده‌ساز عمومی context بریده نمی‌شود.
- **زمان‌بندی:** `schedule_command` تسک یک‌باره یا تکرارشونده به نام توکن سازنده ذخیره می‌کند. فقط مالک می‌تواند آن‌ها را ببیند یا cancel کند. هنگام هر اجرا سیاست زنده دوباره بررسی می‌شود: مالک هنوز وجود دارد، read-only نیست، shell روشن است، scope مربوط هنوز هست، دستور با allowlist جاری می‌خواند و حالت approval-required نیست. اجرای عمل در audit با نام `scheduled_execution` ثبت می‌شود. تسک‌های قدیمی بدون مالک اجرا نمی‌شوند.
- **automation:** تریگرهای interval، tool، webhook، file و health ابزارهای مجاز را اجرا می‌کنند. قوانین به توکن مالک محدود هستند. `automation_trigger` شرایط قانون را می‌سنجد و برای هر نوع تریگر اجرا را انجام می‌دهد. ابزارهای control-plane و approval نمی‌توانند action یک automation باشند. actionها از همان handlerهای سیاست و audit عبور می‌کنند.
- **recovery:** بازیابی خودکار پیش‌فرض خاموش است (`RAMCP_AUTONOMOUS=1` فقط کارهای مجاز autonomy را فعال می‌کند). حداقل ریسک هر ابزار از خودش تعیین می‌شود: shell، حذف، سرویس، حذف پکیج، دیتابیس/SQL و پلاگین حداقل «critical» هستند و سایر تغییرها حداقل «high». قانون نمی‌تواند اجرای `run_command` را «low» جا بزند. فعال‌سازی high و critical متغیرهای جدا دارند؛ جزئیات در [SECURITY.md](SECURITY.md).
- **webhook:** با `ramcp webhook add --url ... --events tool.error,tool.success` اعلان‌های خروجی را تنظیم کنید. `*` هر دو را انتخاب می‌کند. CLI دیگر شمارندهٔ ساختگی هر پردازه را چاپ نمی‌کند؛ موفقیت تحویل را با مانیتورینگ مقصد خودتان بسنجید.

## آدرس ثابت با Tailscale

برای داشتن یک نام HTTPS ثابت در طول restartها، گزینهٔ داخلی Tailscale Funnel است:

```bash
ramcp tunnel --stable
# معادل: ramcp tunnel --provider tailscale
```

آدرس `https://<machine>.<tailnet>.ts.net/<token>/mcp` چاپ می‌شود. `--provider tailscale-serve` همین نام را فقط در اختیار دستگاه‌های همان tailnet می‌گذارد. `--tailscale-port` پورت 443 (پیش‌فرض)، 8443 یا 10000 را برای Funnel انتخاب می‌کند. gateway هیچ‌وقت `tailscale funnel reset` اجرا نمی‌کند. اگر mapping به سرویس دیگری تعلق داشته باشد رد می‌کند؛ mapping یکسان موجود را به‌صورت read-only استفاده می‌کند؛ mapping ساختهٔ خودش را هنگام خاموشی تمیز حذف می‌کند؛ بعد از crash با marker آن را adopt می‌کند و اگر mapping جدید health را رد کند rollback می‌کند. اگر تونل ثابت ناسالم شود URL را عوض نمی‌کند و به provider تصادفی سوییچ نمی‌کند؛ فقط mapping را دوباره تطبیق می‌دهد.

پیش‌نیازها روی ماشین: Tailscale نصب و وارد شده، MagicDNS و گواهی‌های HTTPS در tailnet فعال، و برای Funnel عمومی قابلیت Funnel برای آن node. نصب‌کنندهٔ سرویس این پرچم‌ها را حفظ می‌کند:

```bash
sudo env "PATH=$PATH" ramcp service install --tunnel --stable --tailscale-port 443
```

راهنمای کامل، رفتار مالکیت و تست واقعی: [آدرس ثابت Tailscale](docs/stable-url-tailscale.fa.md) (نسخهٔ انگلیسی: [اینجا](docs/stable-url-tailscale.md)).

**دربارهٔ دسترس‌پذیری:** نام ثابت به‌معنای تضمین اتصال نیست. Tailscale به control plane و relayهای خود وابسته است؛ شبکه‌ای که آن‌ها را مسدود کند یا اختلال provider می‌تواند باعث شود آدرس عوض نشود ولی سرویس موقتاً جواب ندهد. تونل‌های موقت Cloudflare Quick Tunnel، Pinggy، localhost.run و NPort در بعضی شبکه‌ها راحت‌تر باز می‌شوند اما نام رایگانشان با ساخت دوبارهٔ تونل عوض می‌شود. حالت auto یک quick provider در دسترس انتخاب و آخرین انتخاب موفق را به خاطر می‌سپارد. Direct HTTP به پورت ورودی و firewall نیاز دارد. Cloudflare Tunnel نام‌دار روی دامنهٔ خودتان در roadmap است و پیاده‌سازی نشده.

اگر gateway پیش از آماده شدن شبکه یا Tailscale بالا بیاید، gateway محلی کار می‌کند ولی تونل ممکن است برقرار نشود؛ `ramcp status` را ببینید و سرویس/پردازه را restart کنید. تلاش خودکار در شروع در roadmap است.

## اجرای همیشگی

بدون service manager می‌توانید از TUI در پس‌زمینه شروع کنید یا خودتان فرمان foreground را زیر supervisor اجرا کنید:

```bash
ramcp start                       # فقط gateway محلی
ramcp start --tunnel --provider cloudflare
ramcp stop                        # توقف gateway دستی؛ برای سرویس مدیریت‌شده نیست
```

گزینه‌های `--port`، `--host`، `--direct`، `--direct-port`، `--read-only` و `--debug` برای `start` هستند. `ramcp tunnel --direct` یک پورت داینامیک بالا انتخاب و سلامت محلی و لبه را بررسی می‌کند. endpointهای زنده در `runtime.json` می‌نشینند؛ `status`، `url` و `doctor` هاست/پورت واقعی پردازهٔ زنده را به مقادیر config ترجیح می‌دهند.

### systemd (لینوکس)

config را به‌عنوان همان کاربری بسازید که از آن استفاده می‌کنید، بعد unit را با sudo نصب کنید:

```bash
ramcp init
ramcp policy allow /srv/myapp
ramcp policy shell on
sudo env "PATH=$PATH" ramcp service install --domain mcp.example.com
ramcp url
```

نصب‌کننده config کاربر فراخوان sudo را می‌خواند و `HOME` یونیت را روی همان کاربر می‌گذارد؛ پس سرویس و CLI معمولی شما یک config دارند. اگر باینری npm شما در `secure_path` سودو نیست، شکل `sudo env "PATH=$PATH" ramcp ...` لازم است. اگر عمداً همه‌چیز را با root ساخته‌اید (`sudo ramcp init`)، واحد از config root استفاده می‌کند و باید دستورهای مدیریتی را هم با sudo بزنید.

```bash
sudo env "PATH=$PATH" ramcp service start
sudo env "PATH=$PATH" ramcp service restart
sudo env "PATH=$PATH" ramcp service stop
ramcp service status
sudo journalctl -u remote-access-mcp -f
sudo env "PATH=$PATH" ramcp service uninstall
```

گزینهٔ `--domain` فقط روی لینوکس با systemd است و vhost یا nginx می‌نویسد؛ TLS را reverse proxy/CDN یا گواهی خودتان باید تأمین کند. برای HTTPS کامل بدون reverse proxy از `--tunnel --stable` استفاده کنید.

### launchd (macOS)

```bash
ramcp service install
ramcp service start
ramcp service restart
ramcp service stop
ramcp service logs -f
ramcp service uninstall
```

عامل per-user است، در load اجرا می‌شود و در پوشهٔ config فایل `gateway.log` می‌نویسد. `service logs -f` علاوه بر append، کوتاه‌شدن/چرخش فایل را هم دنبال می‌کند. sudo لازم نیست.

### Scheduled Task (ویندوز)

```powershell
ramcp service install
ramcp service status
ramcp service restart
ramcp service stop
ramcp service uninstall
```

تسک هنگام ورود همان کاربر و با دسترسی محدود اجرا می‌شود و پرچم‌های تونل/provider/Tailscale را مثل نصب‌کننده‌های یونیکس حفظ می‌کند. محدودیت فعلی: stdout/stderr تسک ویندوز به `gateway.log` هدایت نمی‌شود؛ بنابراین `ramcp service logs` آنجا فایل لاگ پیدا نمی‌کند. برای لاگ‌گرفتن در ویندوز foreground یا دکمهٔ اجرای پس‌زمینهٔ TUI را استفاده کنید. `--domain` در ویندوز پشتیبانی نمی‌شود.

## فایل‌ها، پشتیبان و audit

| سیستم | پوشهٔ داده |
|---|---|
| لینوکس | `$XDG_CONFIG_HOME/remote-access-mcp` یا `~/.config/remote-access-mcp` |
| macOS | `~/Library/Application Support/remote-access-mcp` |
| Windows | `%APPDATA%\remote-access-mcp` |

`config.json` شامل توکن‌ها و سیاست است و روی POSIX با mode 0600 ساخته می‌شود. `ramcp config show` آن را با secretها چاپ می‌کند. `ramcp config export [--out FILE]` یک backup کامل با mode 0600 می‌سازد؛ مسیر پیش‌فرض `~/ramcp-export.json` است، نه پوشهٔ جاری. `ramcp config import FILE` قبل از جایگزینی ساختار، فیلدهای توکن، scopes، نقش‌ها، webhookها و سقف‌ها را اعتبارسنجی می‌کند و یک نسخهٔ `.bak-*` زمان‌دار نگه می‌دارد. `--merge` هاست/پورت/public host محلی را نگه می‌دارد و توکن‌ها و webhookها را اضافه می‌کند. مسیر فایل audit در backup همان‌طور که هست وارد می‌شود؛ اگر بین دو ماشین منتقل می‌کنید آن را بررسی کنید.

audit به‌صورت پیش‌فرض در `audit.jsonl` است و hash chain دارد:

```bash
ramcp audit --limit 50
ramcp audit --tool run_command --since 2026-12-01T00:00:00Z --json
ramcp audit chain       # سالم: exit 0؛ دست‌کاری یا خاموش بودن audit: exit 2
```

آرگومان‌ها قبل از ثبت بر اساس کلیدهای حساس به‌صورت بازگشتی redact می‌شوند؛ شامل headerهای تودرتو و آرگومان‌های action در automation/task. مقدارهای طولانی کوتاه می‌شوند. مقدار نامعتبر برای `--since` یا `--limit` رد می‌شود. اگر audit خاموش باشد، `audit chain` با خطا خارج می‌شود و `audit --json` مقدار `[]` می‌دهد.

دستورهای فقط‌خواندنی مثل `status`، `url`، `doctor`، `scopes`، `audit`، `token list`، `schedule list`، `approvals list` و داشبورد TUI در صورت نبود config چیزی نمی‌سازند؛ پیام `ramcp init` می‌دهند.

## ابزارهای داخلی

نسخهٔ 5 دارای **121 ابزار داخلی** در این گروه‌هاست. فهرست دقیق نسخهٔ نصب‌شده را `ramcp scopes` نشان می‌دهد؛ `doctor` سلامت محیط را می‌سنجد نه فهرست ابزارها را.

| گروه | کاربرد |
|---|---|
| فایل و انتقال | خواندن/نوشتن/ویرایش/حذف/جستجو، اطلاعات فایل، آپلود/دانلود دودویی با SHA-256؛ متن جایگزین در edit کاملاً literal است و `$&` و مانند آن را تفسیر نمی‌کند |
| shell و jobها | اجرای فرمان با انتخاب شل، دیدن/کشتن پردازه‌ها، job پس‌زمینه و parallel |
| Git و پروژه | بازبینی مخزن و workflow محلی، تحلیل پروژه، سلامت، impact و profile |
| دیتابیس | SQLite schema/query و آداپتور CLI برای MySQL، PostgreSQL و Redis |
| سرویس، پکیج، پردازه، لاگ | وضعیت و اقدام با واحدهای محافظت‌شده، فهرست/نصب/حذف پکیج، لاگ و journal، تشخیص سیستم |
| شبکه | `http_request`، `web_fetch`، `port_check` با محافظ SSRF، port scan محلی و اطلاعات شبکه |
| برنامه‌ریزی و تغییرها | plan، snapshot/rollback، change set، task با سطح autonomy و پروفایل agent |
| زمان‌بندی، automation، recovery | دستورهای مالک‌دار، قوانین رویدادی، webhook، قوانین خودترمیمی و incidentها |
| امنیت و عملیات | secret scan، بررسی پورت‌های باز، ماسک محیط، بررسی nginx، health monitoring |
| زیرساخت و مرورگر | Docker/Kubernetes/Cloudflare با CLI محلی در صورت وجود؛ مرورگر برای بازکردن/استخراج/اسکرین‌شات به Playwright اختیاری نیاز دارد |
| context، intelligence، منابع | آمار/حافظه/diff/budget، GitHub/Sentry/Git، proxy برای Context7 و Codebase Memory |
| پلاگین، منابع و promptها | پلاگین local سندباکس‌شده، MCP resource و prompt templates |

برخی ابزارها به نرم‌افزار یا credential روی ماشین نیاز دارند و در نبود آن پیام واضح می‌دهند. ابزار دیتابیس از `mysql`، `psql` یا `redis-cli` نصب‌شده استفاده می‌کند. متغیر محیطی credential باید **رمز عبور** باشد (برای Redis از `REDISCLI_AUTH` استفاده می‌شود؛ برای psql و mysql به‌ترتیب `PGPASSWORD` و `MYSQL_PWD` به فرزند داده می‌شود). PostgreSQL با `psql -c` اجرا می‌شود و فرمان Redis بدون شل به argv تقسیم می‌شود. `browser` نیاز به نصب جداگانهٔ `playwright` یا `playwright-core` دارد و جزو وابستگی اصلی نیست.

### محدودهٔ ابزار Git

ابزار `git` عمداً از اجرای آزاد git در shell محدودتر است. بدون `shell_enabled` فقط بازبینی می‌دهد: status، log، diff، show، grep، blame، فهرست branch/tag، rev-parse و مشابه. دستورهای محلیِ نوشتن مثل add، commit، checkout، stash، merge، cherry-pick و restore به `--shell` نیاز دارند، چون hookها، فیلترهای clean/smudge و merge driver داخل مخزن می‌توانند کد اجرا کنند. rebase، bisect run، نوشتن config، clone، worktree، archive، apply، external diff/textconv و هر چیزی که مسیر دلخواه بنویسد یا برنامهٔ بیرونی اجرا کند در این ابزار رد می‌شود؛ این کارها را در صورت لزوم با `run_command` و سیاست shell انجام دهید. فراخوانی‌های git از hook/fsmonitor/signing/pager ناامن جلوگیری می‌کنند، متغیرهای `GIT_*` ارث‌بری‌شده را نادیده می‌گیرند و گزینه‌های سخت‌گیرانه دارند. توکن read-only می‌تواند Git را فقط بخواند.

## نکات امنیتی

خلاصه: **توکن یک capability است.** توکن دارای shell مثل حساب shell حساب کنید و نصب پلاگین را مثل نصب نرم‌افزار روی ماشین.

- ابزارهای فایل با مسیرهای مجاز/ممنوع همان توکن محدود می‌شوند. resolve با `lstat` و real path انجام می‌شود و symlink شکسته هم تا مقصدش دنبال می‌شود، تا نتوان با symlink بیرون مسیر مجاز نوشت. shell پس از فعال‌شدن به مسیرهای مجاز sandbox نمی‌شود.
- HTTP خروجی نام میزبان و همهٔ پاسخ‌های DNS را می‌سنجد، اتصال را به IP مجازِ بررسی‌شده pin می‌کند، هر redirect را دوباره بررسی می‌کند، downgrade از HTTPS به HTTP و فرستادن credential به origin دیگر را رد می‌کند و اندازهٔ پاسخ را محدود می‌کند. IPv4/IPv6 از جمله فرم براکت‌دار و IPv4-mapped را تجزیه می‌کند. loopback، private، link-local، metadata، CGNAT، documentation و رزرو رد می‌شوند. مرورگر اختیاری URL ناوبری و subresourceها را بررسی می‌کند اما پردازهٔ Chromium خودش DNS را resolve می‌کند؛ آن را sandbox شبکه‌ای ندانید.
- پلاگین‌ها out-of-process و روی لینوکس sandbox هستند؛ نصب/حذف فقط با توکن نقش `admin`، اعتبارسنجی manifest/integrity و نام تک‌بخشی ممکن است. روی macOS/Windows اجرای پلاگین بسته است مگر opt-in صریح unsandboxed تنظیم شود. فقط پلاگین مورد اعتماد نصب کنید.
- آرگومان‌های Git allowlist کوچک دارند. `sqlite_query` دقیقاً یک statement را prepare می‌کند (هیچ‌وقت `exec`)، `ATTACH`، `DETACH`، `load_extension`، `VACUUM INTO` و statement دوم را رد می‌کند و تعداد تغییر واقعی را برمی‌گرداند. SQLite، دیتابیس، shell و تغییر فایل‌ها توکن غیر read-only می‌خواهند.
- سیاست مسیر و read-only از config زنده دوباره خوانده می‌شود؛ تغییر تنظیمات sessionهای stateful را می‌بندد تا کلاینت با سیاست جدید دوباره initialize کند. اجرای زمان‌بندی‌شده هر بار توکن مالک را بررسی می‌کند. actionهای automation از همان gate و audit عبور می‌کنند.
- `service_action` برای ssh/sshd، خود gateway، systemd/dbus/network و معادل‌های ویندوزی از جمله نام‌های `.service` محافظت می‌کند. نام پکیج نمی‌تواند با `-` شبیه option شروع شود.
- secretها در audit در هر عمقی redact می‌شوند. `environment_inspect` کلیدهای حساس و credential داخل URL (userinfo و query) را ماسک می‌کند. فایل config و backup روی POSIX با mode 0600 هستند.
- ابزارهای plugin و integrationهای اختیاری وقتی scopes توکن خالی نباشد به scope مربوط نیاز دارند. خالی‌بودن scopes یعنی همهٔ ابزارها؛ به همین دلیل قبل از استفادهٔ از راه دور، توکن پیش‌فرض را محدود کنید.

`ramcp doctor` سلامت gateway محلی، شل‌ها، سرویس، آمادگی تونل و hash chain را بررسی می‌کند. برای گزارش امنیتی [SECURITY.md](SECURITY.md) را ببینید. این پروژه مرز مجوز برای کلاینت همکار است، نه دفاع در برابر کسی که از قبل حساب سیستم‌عامل شما را دارد یا کلاینتی که به آن shell داده‌اید.

## مرجع سریع CLI

| فرمان | کار |
|---|---|
| `ramcp` | TUI تعاملی، فقط در ترمینال واقعی |
| `ramcp init [--paths a,b]` | ساخت config و توکن اول؛ اگر ساخته شده باشد فقط مسیر اضافه می‌کند |
| `ramcp start [--tunnel] [--provider P] [--direct] [--port N] [--host H] [--read-only]` | اجرای foreground |
| `ramcp stop` | توقف gateway دستی؛ اگر سرویس فعال باشد رد می‌کند |
| `ramcp tunnel [--stable\|--provider P] [--tailscale-port N] [--direct]` | اجرای gateway + اتصال موقت، ثابت یا مستقیم |
| `ramcp url [token]` | آدرس connector با endpoint زنده یا public host |
| `ramcp status` | خلاصهٔ config، سرویس، listener زنده و تونل |
| `ramcp doctor` | بررسی config، gateway، سرویس، شل‌ها، cloudflared، Tailscale و audit |
| `ramcp policy allow\|deny\|shell\|scopes\|readonly …` | مدیریت سیاست توکن و read-only سراسری |
| `ramcp token list\|add\|show\|rotate\|revoke …` | مدیریت توکن؛ revoke شناسه می‌خواهد |
| `ramcp approvals list\|approve ID\|reject ID` | تصمیم دربارهٔ دستورهای approval-required |
| `ramcp schedule list [--json]` | خواندن تسک‌ها؛ فایل خراب خطا می‌دهد |
| `ramcp audit [filters]` / `audit chain` | جست‌وجو یا بررسی hash chain |
| `ramcp webhook add\|list\|on\|off\|remove …` | اعلان‌های tool.success/tool.error |
| `ramcp service install\|start\|stop\|restart\|status\|logs [-f]\|uninstall` | مدیریت systemd، launchd یا Scheduled Task |
| `ramcp config show\|export\|import …` | نمایش، backup یا import اعتبارسنجی‌شده |
| `ramcp update [--dry-run] [--force]` | به‌روزرسانی npm با مقایسهٔ نسخه، timeout و گزارش صادقانهٔ restart |
| `ramcp scopes` / `ramcp version` / `ramcp --help` | گروه‌ها / نسخه / راهنما |

`update` روی لینوکس دیگر بدون دلیل root نمی‌خواهد؛ خود npm دربارهٔ دسترسی تصمیم می‌گیرد. اگر restart سرویس root لازم داشته باشد، بسته به‌روز می‌شود و CLI می‌گوید `sudo ramcp service restart` را اجرا کنید.

## توسعه

```bash
git clone https://github.com/AmirAliManzar/remote-access-mcp.git
cd remote-access-mcp
npm ci
npm run build       # تست‌های CLI و boot از dist/ استفاده می‌کنند
npm test
npm run lint
npm pack --dry-run  # prepack خودش dist/ را می‌سازد
```

تست‌ها hermetic هستند (HOME موقت، بدون دست‌زدن به config یا سرویس واقعی). تست شل‌ها bash، zsh، fish، sh، dash، ksh، PowerShell 7/5.1 و cmd.exe واقعی را در صورت وجود اجرا می‌کند و Tailscale با یک حالت CLI شبیه‌سازی‌شده شامل مالکیت، تداخل، cleanup و rollback آزمایش می‌شود. workflow `cross-platform.yml` همین مجموعه و smoke نصب‌کننده‌ها را روی لینوکس، macOS و ویندوز اجرا می‌کند. ورود به tailnet واقعی یک مرحلهٔ پذیرش توسط اپراتور است که در راهنمای Tailscale آمده.

برای مشارکت [CONTRIBUTING.md](CONTRIBUTING.md) و [AGENTS.md](AGENTS.md) را ببینید. تغییر امنیتی باید regression test داشته باشد و تغییر بسته‌بندی با build تمیز و `npm pack --dry-run` بررسی شود.

## مستندات

- [امنیت و گزارش آسیب‌پذیری](SECURITY.md)
- [آدرس ثابت HTTPS با Tailscale](docs/stable-url-tailscale.fa.md) · [English](docs/stable-url-tailscale.md)
- [تغییرات نسخه‌ها](CHANGELOG.md)
- [Roadmap و محدودیت‌های شناخته‌شده](ROADMAP.md)
- [مشارکت](CONTRIBUTING.md)
- [English README](README.md)
- خلاصه‌ترجمه‌ها: [简体中文](README.zh-CN.md) · [Türkçe](README.tr.md) · [Русский](README.ru.md) · [العربية](README.ar.md). این خلاصه‌ها ممکن است از README انگلیسی عقب بمانند؛ نسخهٔ انگلیسی مرجع است.

## مجوز

MIT © Amir Ali Manzar
