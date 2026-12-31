// SPDX-License-Identifier: Apache-2.0
// Picture viewer. Without JavaScript each thumbnail is a plain link to its picture.

const viewer = document.getElementById('caw-viewer');
const thumbs = [...document.querySelectorAll('.caw-thumb')];

if (viewer?.showModal && thumbs.length) {
  const image = viewer.querySelector('img');
  const stage = viewer.querySelector('.caw-viewer-stage');
  const steps = [...viewer.querySelectorAll('[data-step]')];
  let index = 0;

  const show = (next) => {
    index = next;
    const { title, caption } = thumbs[index].dataset;
    image.src = thumbs[index].href;
    image.alt = `${title}. ${caption}`;
    viewer.classList.toggle('is-wide', thumbs[index].classList.contains('caw-wide'));
    viewer.querySelector('#caw-viewer-title').textContent = title;
    viewer.querySelector('#caw-viewer-count').textContent = `${index + 1} of ${thumbs.length}`;
    viewer.querySelector('#caw-viewer-caption').textContent = caption;
    steps[0].disabled = index === 0;
    steps[1].disabled = index === thumbs.length - 1;
    stage.scrollTop = 0;
  };
  const move = (by) => {
    if (thumbs[index + by]) show(index + by);
  };

  thumbs.forEach((thumb, i) =>
    thumb.addEventListener('click', (event) => {
      if (event.metaKey || event.ctrlKey || event.shiftKey) return;
      event.preventDefault();
      show(i);
      viewer.showModal();
    }),
  );
  steps.forEach((button) => button.addEventListener('click', () => move(Number(button.dataset.step))));
  viewer.querySelector('[data-close]').addEventListener('click', () => viewer.close());
  viewer.addEventListener('click', (event) => event.target === viewer && viewer.close());
  viewer.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowLeft') move(-1);
    if (event.key === 'ArrowRight') move(1);
  });
  viewer.addEventListener('close', () => thumbs[index].focus());
}
