function inefficientSearch(data: any[], target: any): any {
  for (let j = 0; j < data.length; j++) {
    if (data[j] === target) {
      return data[j]
    }
  }
}
