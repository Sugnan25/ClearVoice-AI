declare module 'ffprobe-static' {
  const ffprobeStatic: { path: string };
  export default ffprobeStatic;
}

declare module '@ffmpeg-installer/ffmpeg' {
  const ffmpegInstaller: { path: string; version?: string; url?: string };
  export default ffmpegInstaller;
}
