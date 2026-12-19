"""Run with Python and Pillow to refresh the Mac and Windows artwork."""

from pathlib import Path

from PIL import Image, ImageChops, ImageDraw, ImageFilter, ImageOps

ROOT = Path(__file__).resolve().parents[1]
SIZE = (1024, 1024)


def wave():
    """The three levels and ear of the D also work alone in the Mac menu bar."""
    mask = Image.new("L", SIZE)
    draw = ImageDraw.Draw(mask)
    for x, height in [(218, 180), (350, 542), (482, 288)]:
        draw.rounded_rectangle((x, 512 - height // 2, x + 84, 512 + height // 2), 42, 255)
    draw.arc((274, 252, 794, 772), -90, 90, fill=255, width=84)
    for y in (252, 688):
        draw.ellipse((492, y, 576, y + 84), fill=255)
    return mask


def gradient(top, bottom, mask):
    """Fill a mask with a vertical color ramp."""
    image = ImageOps.colorize(Image.linear_gradient("L").resize(SIZE), top, bottom).convert("RGBA")
    image.putalpha(mask)
    return image


def app_icon():
    """Light the tile with the same cyan and rose glow as the Studio waveform."""
    mask = Image.new("L", SIZE)
    ImageDraw.Draw(mask).rounded_rectangle((100, 100, 924, 924), 194, 255)
    tile = gradient("#7168ff", "#241788", mask)
    for x, y, radius, color in [(165, 120, 345, "#0addff"), (890, 180, 330, "#fb70e8"), (825, 830, 250, "#671dff")]:
        glow = Image.new("RGBA", SIZE, color)
        light = Image.new("L", SIZE)
        ImageDraw.Draw(light).ellipse((x - radius, y - radius, x + radius, y + radius), 210)
        glow.putalpha(ImageChops.multiply(light.filter(ImageFilter.GaussianBlur(126)), mask))
        tile.alpha_composite(glow)
    rim = ImageChops.subtract(mask, mask.filter(ImageFilter.GaussianBlur(16)))
    tile.alpha_composite(gradient("#e7ffff", "#6f80ff", rim))
    mark = wave()
    shadow = Image.new("RGBA", SIZE, "#150452")
    shadow.putalpha(ImageChops.offset(mark, 0, 18).filter(ImageFilter.GaussianBlur(17)).point(lambda i: i * .62))
    tile.alpha_composite(shadow)
    tile.alpha_composite(gradient("#ffffff", "#d9edff", mark))
    return tile


def export():
    """Generate packaged icons, the Studio logo and tray variants at their display sizes."""
    icon = app_icon()
    icon.save(ROOT / "build/icon.icns")
    icon.save(ROOT / "Windows/build/icon.ico", sizes=[(s, s) for s in (16, 20, 24, 32, 40, 48, 64, 128, 256)])
    icon.resize((256, 256), Image.Resampling.LANCZOS).save(ROOT / "Windows/assets/icon.png")

    tile = icon.crop((100, 100, 925, 925))
    tile.resize((96, 96), Image.Resampling.LANCZOS).save(ROOT / "ui/mark.png")
    tray = tile.resize((128, 128), Image.Resampling.LANCZOS)
    tray.resize((32, 32), Image.Resampling.LANCZOS).save(ROOT / "Windows/assets/tray.png")
    ImageDraw.Draw(tray).ellipse((52, 52, 127, 127), fill="#ed1b3b", outline="white", width=8)
    tray.resize((32, 32), Image.Resampling.LANCZOS).save(ROOT / "Windows/assets/tray-recording.png")

    template = Image.new("RGBA", SIZE)
    template.putalpha(wave())
    template = template.crop((168, 174, 844, 850))
    for suffix, size in [("", 18), ("@2x", 36)]:
        template.resize((size, size), Image.Resampling.LANCZOS).save(ROOT / f"assets/trayTemplate{suffix}.png")


if __name__ == "__main__":
    export()
