terraform {
  required_version = ">= 1.11" # write-only arguments, which keep the password out of the state
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.7"
    }
  }
  # shortcut: the state is a local file, move it to an S3 backend as soon as two people work on this.
}

provider "aws" {
  region              = var.region
  profile             = "casino" # never the default login, which may belong to another company
  allowed_account_ids = [var.account_id]
  default_tags {
    tags = { Project = var.name }
  }
}
