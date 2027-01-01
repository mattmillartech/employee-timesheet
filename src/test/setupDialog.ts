// jsdom does not implement HTMLDialogElement.prototype.showModal / close.
// Provide a minimal polyfill so any test rendering ModalDialog works in jsdom.
if (typeof HTMLDialogElement !== 'undefined') {
  if (typeof HTMLDialogElement.prototype.showModal !== 'function') {
    HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement): void {
      if (this.open) {
        throw new DOMException('Dialog is already open', 'InvalidStateError');
      }
      this.setAttribute('open', '');
    };
  }
  if (typeof HTMLDialogElement.prototype.close !== 'function') {
    HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement): void {
      this.removeAttribute('open');
    };
  }
}
