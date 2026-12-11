class ErrorResponse extends Error {
  /**
   * `message` may be a list of problems (a refused receipt, a form with several mistakes). The list is
   * kept as `errors` so the API can answer with an array (root CLAUDE.md §4.1), and joined on separate
   * lines for logs and anything that only reads `message`.
   */
  constructor(message, statusCode) {
    const list = Array.isArray(message) ? message.map(String) : null;
    super(list ? list.join('\n') : message);
    this.statusCode = statusCode;
    if (list) this.errors = list;
  }
}

export default ErrorResponse;
