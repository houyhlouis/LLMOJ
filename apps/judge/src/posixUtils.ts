import fs from "fs";

import bindings from "bindings";

const posixUtils = bindings("posix");

/**
 * A list of dispose functions. Functions can be added to be executed when "dispose" is called.
 */
export class Disposer {
  private disposeFunctions: (() => void)[] = [];

  add(disposeFunction: () => void) {
    this.disposeFunctions.push(disposeFunction);
  }

  dispose() {
    this.disposeFunctions.forEach(f => f());
    this.disposeFunctions = [];
  }
}

export class FileDescriptor {
  private closed = false;

  constructor(
    public fd: number,
    private disposer: Disposer
  ) {
    this.setCloseOnExec(true);
    disposer.add(() => this.close());
  }

  /**
   * Set or clear `O_CLOEXEC` flag on the file descriptor.
   */
  setCloseOnExec(closeOnExec: boolean) {
    posixUtils.fcntl_set_cloexec(this.fd, closeOnExec);
  }

  /** A stream that adopted this descriptor is now responsible for closing it. */
  detach() {
    this.closed = true;
  }

  close() {
    if (this.closed) return;
    posixUtils.close(this.fd);
    this.closed = true;
  }
}

export interface Pipe {
  read: FileDescriptor;
  write: FileDescriptor;
}

export function createPipe(disposer: Disposer): Pipe {
  const pipe = posixUtils.pipe();
  return {
    read: new FileDescriptor(pipe.read, disposer),
    write: new FileDescriptor(pipe.write, disposer)
  };
}

/** Only a short, fixed-format case assignment fits here. One write into
 * an empty pipe cannot block on a generator that has not started yet. */
export function caseInputPipe(disposer: Disposer, data: string | Buffer) {
  const input = Buffer.isBuffer(data) ? data : Buffer.from(data);
  if (input.length > 128) throw new Error("Invalid generator input");
  const pipe = createPipe(disposer);
  if (fs.writeSync(pipe.write.fd, input) !== input.length) throw new Error("Incomplete generator input");
  pipe.write.close();
  return pipe.read;
}

export function createSharedMemory(size: number, disposer: Disposer): FileDescriptor {
  const fd: number = posixUtils.memfd_create("SharedMemory", 0);
  posixUtils.ftruncate(fd, size);
  return new FileDescriptor(fd, disposer);
}
