{pkgs}: {
  deps = [
    pkgs.harfbuzz
    pkgs.freetype
    pkgs.fontconfig
    pkgs.util-linux
    pkgs.pkg-config
    pkgs.pixman
    pkgs.librsvg
    pkgs.giflib
    pkgs.libjpeg
    pkgs.pango
    pkgs.cairo
  ];
}
