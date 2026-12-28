variable "account_id" {
  description = "The only AWS account Terraform may touch. With any other login it stops before doing anything."
  type        = string
  validation {
    condition     = can(regex("^\\d{12}$", var.account_id))
    error_message = "An AWS account number has 12 digits."
  }
}

variable "region" {
  type    = string
  default = "ap-northeast-1" # Tokyo
}

variable "name" {
  description = "Prefix for the names of all resources."
  type        = string
  default     = "casino"
}

variable "allowed_cidr" {
  description = "The only addresses that may reach the services, e.g. 203.0.113.7/32. There is no authentication: whoever gets in can move money."
  type        = string
  validation {
    condition     = can(cidrhost(var.allowed_cidr, 0)) && try(tonumber(split("/", var.allowed_cidr)[1]) >= 24, false)
    error_message = "Use a small IPv4 range, /24 or smaller. The services have no authentication and must not be open to the internet."
  }
}

variable "image_tag" {
  description = "Tag of the images in ECR, e.g. the git commit. Tags can't be overwritten, so a tag always means the same code."
  type        = string
}

variable "migrate_command" {
  description = "Starts the migrate task. Only the tests change it: Terraform runs it even when AWS is simulated."
  type        = string
  default     = "sh run-migrate.sh"
}

variable "alarm_email" {
  description = "Receives the alarms. AWS first sends a mail to confirm the address."
  type        = string
}
