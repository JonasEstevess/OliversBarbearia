// Escolhe uma foto no aparelho, recorta quadrada (um pouco acima do centro, onde
// costuma estar o rosto) e comprime para ~640×640 antes de enviar.
// Usado pelo painel de computador e pelo painel do app.
export async function pickPhoto({ size = 640, quality = 0.82 } = {}) {
  const input = Object.assign(document.createElement('input'), { type: 'file', accept: 'image/*' });
  const file = await new Promise((resolve) => {
    input.onchange = () => resolve(input.files[0]);
    input.click();
  });
  if (!file) return null;
  if (file.size > 25 * 1024 * 1024) throw new Error('Essa imagem é muito grande. Escolha outra.');
  const img = await createImageBitmap(file).catch(() => null);
  if (!img) throw new Error('Não consegui abrir essa imagem. Tente outra (JPG ou PNG).');
  const side = Math.min(img.width, img.height);
  const canvas = Object.assign(document.createElement('canvas'), { width: size, height: size });
  const sx = (img.width - side) / 2;
  const sy = Math.max(0, (img.height - side) * 0.35);
  canvas.getContext('2d').drawImage(img, sx, sy, side, side, 0, 0, size, size);
  img.close?.();
  let data = canvas.toDataURL('image/webp', quality);
  if (!data.startsWith('data:image/webp')) data = canvas.toDataURL('image/jpeg', quality);
  return data;
}
