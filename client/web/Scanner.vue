<script setup lang="ts">
import { ref, onUnmounted } from "vue";
import { Camera, Image } from "lucide-vue-next";
const emit = defineEmits<{ decoded: [value: string] }>();
const video = ref<HTMLVideoElement>(),
  status = ref(""),
  scanning = ref(false);
let stream: MediaStream | undefined,
  timer = 0,
  disposed = false;
function stop() {
  clearTimeout(timer);
  scanning.value = false;
  stream?.getTracks().forEach((t) => t.stop());
  stream = undefined;
}
onUnmounted(() => {
  disposed = true;
  stop();
});
async function decode(
  source: CanvasImageSource,
  width: number,
  height: number,
) {
  const { default: jsQR } = await import("jsqr");
  const scale = Math.min(1, 1200 / Math.max(width, height));
  const c = document.createElement("canvas");
  c.width = width * scale;
  c.height = height * scale;
  const ctx = c.getContext("2d")!;
  ctx.drawImage(source, 0, 0, c.width, c.height);
  const data = ctx.getImageData(0, 0, c.width, c.height);
  const found = jsQR(data.data, c.width, c.height);
  if (!found || disposed) return false;
  stop();
  status.value = "已识别，请确认后提交。";
  emit("decoded", found.data);
  return true;
}
async function camera() {
  if (scanning.value) {
    stop();
    return;
  }
  scanning.value = true;
  status.value = "将邀请二维码放在画面中央";
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: "environment" } },
    });
    if (disposed || !scanning.value) {
      stop();
      return;
    }
    video.value!.srcObject = stream;
    await video.value!.play();
    while (scanning.value && video.value) {
      const v = video.value;
      if (v.videoWidth && (await decode(v, v.videoWidth, v.videoHeight)))
        return;
      await new Promise<void>((ok) => {
        timer = window.setTimeout(ok, 240);
      });
    }
  } catch {
    stop();
    status.value = "无法使用摄像头，请选择二维码图片或粘贴邀请链接。";
  }
}
async function photo(event: Event) {
  stop();
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = "";
  if (!file) return;
  try {
    const bitmap = await createImageBitmap(file);
    try {
      if (!(await decode(bitmap, bitmap.width, bitmap.height)))
        status.value = "未识别到二维码，请选择清晰的图片。";
    } finally {
      bitmap.close();
    }
  } catch {
    status.value = "图片读取失败，请粘贴邀请链接。";
  }
}
</script>
<template>
  <div class="inline">
    <button @click="camera">
      <Camera />{{ scanning ? "停止扫码" : "打开摄像头" }}
    </button>
    <button @click="($refs.file as HTMLInputElement).click()">
      <Image />选择图片
    </button>
    <input hidden ref="file" type="file" accept="image/*" @change="photo" />
  </div>
  <video
    v-show="scanning"
    ref="video"
    muted
    playsinline
    style="width: 100%; max-height: 260px"
  ></video>
  <p v-if="status">{{ status }}</p>
</template>
