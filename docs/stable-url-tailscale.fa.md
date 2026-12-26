# آدرس HTTPS ثابت با Tailscale

دستور `ramcp tunnel --stable` یک آدرس ثابت به شکل
`https://<machine>.<tailnet>.ts.net/<token>/mcp` با **Tailscale Funnel**
برمی‌گرداند. نام دامنه متعلق به tailnet شماست و با هر بار اجرای gateway یا
tunnel عوض نمی‌شود؛ به شرطی که نام دستگاه و tailnet ثابت بمانند، gateway در
حال اجرا باشد و به Tailscale دسترسی داشته باشد.

**ثابت بودن آدرس یعنی نام عوض نمی‌شود، نه اینکه سرویس همیشه در دسترس است.**
اگر اینترنت قطع شود یا ISP ارتباط با Control Plane / سرورهای DERP تیل‌اسکیل را
مسدود کند، آدرس همان است اما پاسخ نمی‌دهد. بعد از برگشت ارتباط، همان آدرس
دوباره کار می‌کند.

## ۱. پیش‌نیازها

1. Tailscale را روی همان دستگاهی که gateway اجرا می‌شود نصب و وارد حساب کنید.
   - لینوکس دبیان/اوبونتو و مشتقات: بسته رسمی از
     <https://tailscale.com/download/linux> و سپس `sudo tailscale up`.
   - مک: نسخه App Store یا standalone را باز کنید و وارد شوید. مسیر CLI در مک
     ممکن است `/Applications/Tailscale.app/Contents/MacOS/Tailscale` باشد؛
     `ramcp` این مسیر را خودش پیدا می‌کند.
   - ویندوز: نصب از <https://tailscale.com/download/windows>، ورود و اجرا بودن
     Tailscale. مسیر معمول `C:\Program Files\Tailscale\tailscale.exe` خودکار
     تشخیص داده می‌شود.
2. در کنسول مدیریت Tailscale:
   - **MagicDNS** و **HTTPS certificates** را برای tailnet فعال کنید.
   - **Funnel** را برای این دستگاه مجاز کنید (بخش Access Controls و
     node attributes). Tailscale ممکن است لینک لازم را بار اول خودش نشان دهد.
3. اتصال را بررسی کنید:

   ```bash
   tailscale status --json
   ramcp doctor
   ```

   خط `tailscale` در خروجی doctor باید وضعیت `Running` و یک نام `*.ts.net`
   نشان دهد.

Funnel به‌طور پیش‌فرض خاموش است، فقط روی پورت‌های HTTPS شماره **443، 8443 و
10000** کار می‌کند و محدودیت پهنای باند Tailscale را دارد. مستند رسمی:
[Tailscale Funnel](https://tailscale.com/kb/1223/funnel).

## ۲. اجرا

```bash
ramcp init
ramcp policy allow ~/Projects/my-app
ramcp policy shell on
ramcp tunnel --stable
```

`--stable` مخفف `--provider tailscale` است. خروجی نمونه:

```text
public URL: https://my-machine.tail1234.ts.net/mcp
connector:  https://my-machine.tail1234.ts.net/<token>/mcp
```

برای گرفتن آدرس آماده در هر زمان `ramcp url` را اجرا کنید. آدرس connector را
فقط از خود این دستگاه بردارید؛ token در جای دیگر ماسک می‌شود.

حالت‌های دیگر:

```bash
ramcp tunnel --provider tailscale --tailscale-port 8443  # پورت غیرپیش‌فرض Funnel
ramcp tunnel --provider tailscale-serve                 # خصوصی، فقط داخل tailnet
ramcp tunnel --provider auto                            # روش‌های قبلی با URL موقت
```

### تفاوت Funnel و Serve

- **Funnel** (`tailscale` یا `--stable`): از اینترنت عمومی با توکن gateway قابل
  دسترسی است؛ مناسب ChatGPT/Claude/Grok و کلاینت‌های ابری.
- **Serve** (`tailscale-serve`): فقط برای دستگاه‌های عضو tailnet شما؛ کلاینت
  ابری که وارد tailnet شما نیست نمی‌تواند از آن استفاده کند.

## ۳. رفتار امن و قابل پیش‌بینی

- `ramcp` فقط CLI نصب‌شده Tailscale را صدا می‌زند؛ خودش آن را دانلود نمی‌کند،
  نیازی به root ندارد و `tailscaled` را ری‌استارت نمی‌کند.
- mapping را در حالت background اضافه می‌کند و آدرس عمومی `/health` را بررسی
  می‌کند تا مطمئن شود به همین نسخه از gateway می‌رسد.
- هرگز `tailscale funnel reset` نمی‌زند و handler دیگری را بازنویسی نمی‌کند.
  اگر نام دامنه و پورت HTTPS به سرویس دیگری وصل باشد، با پیام واضح خطا
  می‌دهد.
- mapping ساخته‌شده توسط ramcp در `<data dir>/tailscale/ownership.json` ثبت
  می‌شود و هنگام خروج تمیز (Ctrl+C، SIGTERM یا توقف سرویس) برداشته می‌شود؛
  نام دامنه باقی می‌ماند. اگر برنامه کرش کند، اجرای بعدی mapping متعلق به خود
  را می‌شناسد و تحویل می‌گیرد.
- mapping از قبل موجود که به **همان gateway محلی** اشاره کند، بدون تغییر و
  فقط به‌صورت read-only استفاده می‌شود و بعد از خروج حذف نمی‌شود.
- اگر Tailscale موقتاً ناپایدار شود، ramcp به tunnel تصادفی دیگری سوییچ
  نمی‌کند. اتصال Tailscale خودش برمی‌گردد و ramcp همان URL را نگه می‌دارد.

در صورت نیاز به مسیر غیرمعمول، `RAMCP_TAILSCALE_BIN` را تنظیم کنید. خطای
دسترسی روی لینوکس معمولاً با `sudo tailscale set --operator="$USER"` یا اجرا
با دسترسی کافی حل می‌شود.

## ۴. اجرای دائمی

```bash
# لینوکس با systemd؛ init و policy را اول با کاربر عادی اجرا کنید. sudo همان config کاربر را می‌خواند.
# env PATH باعث می‌شود sudo نصب npm در مسیر کاربر را پیدا کند.
sudo env "PATH=$PATH" ramcp service install --tunnel --stable

# مک: launchd برای همین کاربر
ramcp service install --tunnel --stable

# ویندوز: Scheduled Task در زمان ورود کاربر
ramcp service install --tunnel --stable
```

اول Tailscale را متصل کنید، بعد سرویس gateway را بالا بیاورید. اگر gateway
قبل از آماده شدن Tailscale شروع به کار کند، روی localhost سالم می‌ماند ولی
آدرس عمومی نمی‌گیرد؛ پس از اتصال Tailscale در لینوکس `sudo env "PATH=$PATH" ramcp service restart` و در macOS/ویندوز `ramcp service restart` را
اجرا کنید. تلاش مجدد خودکار هنگام بالا آمدن سرویس در نسخه بعدی اضافه می‌شود.

## ۵. تست واقعی

از یک شبکه بیرونی (مثلاً هات‌اسپات گوشی) اجرا کنید:

```bash
curl -fsS https://my-machine.tail1234.ts.net/health
```

خروجی باید `"status":"ok"` و `"service":"remote-access-mcp"` داشته باشد. سپس
یک درخواست initialize واقعی MCP با آدرس connector بزنید. در پایان شبکه را
موقتاً قطع و وصل کنید؛ همان آدرس باید بدون تغییر در کلاینت AI دوباره کار کند.

## ۶. اینترنت ایران و ناپایداری

Tailscale برای «نام ثابت» گزینه عملی است، ولی هیچ tunnelای اینترنت ناپایدار
یا فیلترینگ را حل نمی‌کند:

- Funnel فقط تا وقتی کار می‌کند که دستگاه شما اتصال خروجی به Control Plane و
  سرورهای relay تیل‌اسکیل را حفظ کند. ممکن است UDP روی برخی ISPهای ایران
  کند/مسدود باشد؛ Tailscale می‌تواند به DERP روی TCP/443 برگردد، اما همان هم
  می‌تواند مسدود یا شلوغ باشد.
- در قطعی کامل یا مسدود شدن کامل دامنه‌های Tailscale، آدرس عوض نمی‌شود ولی
  در دسترس نیست. با برگشت ارتباط، همان آدرس دوباره جواب می‌دهد و ramcp
  provider را عوض نمی‌کند.
- قبل از اتکا، دسترسی را هم از ISP خودتان و هم از یک شبکه بیرونی تست کنید.
  Latency و packet loss از طریق relay می‌تواند زیاد باشد.
- اگر Tailscale از شبکه شما در دسترس نیست، Cloudflare Quick Tunnel موجود
  (`ramcp tunnel`، که از قبل روی HTTP/2 تنظیم شده) ممکن است بهتر وصل شود،
  ولی نام رایگان آن عوض می‌شود. گزینه بعدی برای آدرس ثابت، **Cloudflare
  Tunnel با نام روی دامنه خودتان** است که در این نسخه خودکار نشده است.
- `ramcp tunnel --direct` پشت CGNAT ایران معمولاً جواب نمی‌دهد، TLS ندارد و
  هرگز به‌طور خودکار جایگزین tunnel نمی‌شود.

آدرس ثابت مرز امنیتی نیست. MCP هنوز توکن می‌خواهد، ولی توکن داخل URL است؛
آدرس connector را مثل رمز نگه دارید، کم‌ترین دسترسی لازم را بدهید و در صورت
لو رفتن با `ramcp token rotate <name>` عوضش کنید. اگر فقط دستگاه‌های tailnet
نیاز دارند، `tailscale-serve` امن‌تر است.

## ۷. وضعیت تست

تست‌های خودکار با یک CLI شبیه‌سازی‌شده Tailscale پوشش می‌دهند: تشخیص نام
وضعیت، نصب Funnel/Serve، رد تداخل، استفاده read-only از mapping موجود، تحویل
mapping بعد از کرش، خطای پاک‌سازی، rollback بعد از شکست health و عدم تغییر
خودکار به URL تصادفی. تست‌های CI روی لینوکس، مک و ویندوز وارد حساب واقعی
Tailscale نمی‌شوند؛ تست واقعی tailnet را با بخش ۵ روی حساب خودتان انجام دهید.
